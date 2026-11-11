/**
 * Collect public PR review histories with `gh api graphql`.
 *
 * Layout under `dir` (default data/bench/, gitignored):
 *   state.json               repo list + per-repo cursor → resumable
 *   prs/<owner>__<name>.jsonl  one PrRecord per line, appended page by page
 *
 * Resumable: state.json is rewritten after every page, so a killed run continues from the
 * last cursor. Rate limits: every response reports rateLimit.remaining; below `reserve` we
 * sleep until resetAt. Transient errors back off exponentially, then the repo is marked
 * failed (not done) and collection moves on.
 */
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { countQualifying } from "./dataset.js";
import type { CollectState, PrRecord, RawReview } from "./types.js";

const execFileP = promisify(execFile);

export type GraphqlRunner = (
  query: string,
  vars: Record<string, string | number | null | undefined>,
) => Promise<unknown>;

/** Real runner: shells out to `gh api graphql`. Uses gh's own auth; this code never touches tokens. */
export const ghRunner: GraphqlRunner = async (query, vars) => {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) {
    if (v === null || v === undefined) continue;
    args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
  }
  const { stdout } = await execFileP("gh", args, { maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(stdout);
};

export interface CollectOptions {
  dir: string;
  gh?: GraphqlRunner;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  log?: (msg: string) => void;
  /** Explicit repos (owner/name). Otherwise discovered by search. */
  repos?: string[];
  targetReviewers?: number; // stop once this many reviewers qualify
  /** 200 past outcomes + a test window, so the n=200 learning-curve point is populated. */
  minReviews?: number;
  /** A qualifying reviewer also needs this many not_approved labels, else their labels are all one class. */
  minMinority?: number;
  /** Repos collected in parallel. */
  concurrency?: number;
  /** Discovery keeps repos with at least this many merged PRs. */
  minMergedPrs?: number;
  /** Repos excluded from discovery, e.g. an earlier scan, so a second scan takes the *next* repos in the same ranking. */
  skipRepos?: string[];
  maxPrsPerRepo?: number;
  maxRepos?: number;
  pageSize?: number;
  /** Sleep until reset when fewer than this many points remain. */
  reserve?: number;
}

const REPO_SEARCH = `query($q:String!){
  rateLimit{remaining resetAt}
  search(query:$q,type:REPOSITORY,first:100){nodes{... on Repository{nameWithOwner pullRequests(states:MERGED){totalCount}}}}
}`;

const PR_PAGE = `query($owner:String!,$name:String!,$cursor:String,$n:Int!){
  rateLimit{remaining resetAt}
  repository(owner:$owner,name:$name){
    pullRequests(first:$n,after:$cursor,states:[MERGED,CLOSED],orderBy:{field:CREATED_AT,direction:DESC}){
      pageInfo{hasNextPage endCursor}
      nodes{
        number title bodyText additions deletions changedFiles authorAssociation createdAt
        author{login __typename}
        labels(first:10){nodes{name}}
        commits(last:60){nodes{commit{authoredDate messageHeadline}}}
        reviews(first:20){nodes{state submittedAt bodyText author{login __typename} comments(first:3){nodes{bodyText}}}}
      }
    }
  }
}`;

/** Languages searched when discovering repos, so the scan isn't one ecosystem. */
export const DISCOVERY_LANGS = ["TypeScript", "Python", "Go", "Rust", "Java", "C++", "C#", "JavaScript", "Kotlin", "Swift", "Ruby", "PHP", "C", "Scala", "Elixir", "Dart"];

// ── Parsing (defensive: GraphQL nodes can be null for deleted users, etc.) ──

type Obj = Record<string, unknown>;
const obj = (x: unknown): Obj => (x && typeof x === "object" ? (x as Obj) : {});
const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const str = (x: unknown): string => (typeof x === "string" ? x : "");
const num = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) ? x : 0);

const isBot = (a: Obj): boolean => str(a.__typename) === "Bot" || /(\[bot\]|-bot)$/i.test(str(a.login));

/** Whitespace-collapsed, truncated by code points (never splits a surrogate pair, e.g. an emoji). */
export function summarize(body: string, max = 280): string {
  const s = body.replace(/\s+/g, " ").trim();
  const cps = Array.from(s);
  return cps.length > max ? `${cps.slice(0, max - 1).join("")}…` : s;
}

/** Merge commits (e.g. "Merge branch 'main' into x") are not new author work. Matched by subject: a per-commit `parents` connection costs ~10x the rate limit. */
const MERGE_SUBJECT = /^Merge (branch|pull request|remote-tracking branch|commit|tag) /;

const TRIVIAL = /^(lgtm|looks good|thanks|thank you|nice|great|ship it|:?\+1:?|👍)/i;

/**
 * A comment is substantive when it has ≥ 20 characters of text and isn't just a short pleasantry
 * ("LGTM, thanks!"). A review is substantive if its body or any of its first inline comments is.
 */
export function isSubstantive(...texts: string[]): boolean {
  return texts.some((t) => {
    const s = t.replace(/\s+/g, " ").trim();
    return s.length >= 20 && !(TRIVIAL.test(s) && s.length < 60);
  });
}

export function parsePrNode(repo: string, node: unknown): PrRecord | null {
  const n = obj(node);
  const author = obj(n.author);
  const authorLogin = str(author.login);
  if (!n.number || !str(n.createdAt)) return null;
  const reviews: RawReview[] = [];
  for (const r of arr(obj(n.reviews).nodes).map(obj)) {
    const state = str(r.state);
    if (!str(r.submittedAt)) continue;
    if (state !== "APPROVED" && state !== "CHANGES_REQUESTED" && state !== "COMMENTED") continue;
    const who = obj(r.author);
    const login = str(who.login);
    if (!login || isBot(who) || login === authorLogin) continue;
    const rec: RawReview = { reviewer: login, state, submittedAt: str(r.submittedAt) };
    if (state === "COMMENTED") {
      rec.substantive = isSubstantive(str(r.bodyText), ...arr(obj(r.comments).nodes).map((c) => str(obj(c).bodyText)));
    }
    reviews.push(rec);
  }
  reviews.sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
  const commitDates = arr(obj(n.commits).nodes)
    .map((c) => obj(obj(c).commit))
    .filter((c) => str(c.authoredDate) && !MERGE_SUBJECT.test(str(c.messageHeadline))) // drop merge commits
    .map((c) => str(c.authoredDate))
    .sort();
  return {
    repo,
    number: num(n.number),
    title: str(n.title),
    summary: summarize(str(n.bodyText)),
    additions: num(n.additions),
    deletions: num(n.deletions),
    changedFiles: num(n.changedFiles),
    authorAssociation: str(n.authorAssociation) || "NONE",
    labels: arr(obj(n.labels).nodes).map((l) => str(obj(l).name)).filter(Boolean),
    createdAt: str(n.createdAt),
    reviews,
    commitDates,
  };
}

// ── State ───────────────────────────────────────────────────────────

const stateFile = (dir: string) => join(dir, "state.json");
export const prFile = (dir: string, repo: string) => join(dir, "prs", `${repo.replace("/", "__")}.jsonl`);

export function loadState(dir: string): CollectState {
  const f = stateFile(dir);
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as CollectState) : { repos: [], progress: {} };
}
function saveState(dir: string, s: CollectState): void {
  writeFileSync(stateFile(dir), JSON.stringify(s, null, 2));
}

// ── Driver ──────────────────────────────────────────────────────────

export interface CollectResult {
  repos: number;
  prs: number;
  qualifyingReviewers: number;
  stoppedEarly: boolean;
}

export async function collect(opts: CollectOptions): Promise<CollectResult> {
  const gh = opts.gh ?? ghRunner;
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? (() => {});
  const target = opts.targetReviewers ?? 50;
  const minReviews = opts.minReviews ?? 230;
  const minMinority = opts.minMinority ?? 10;
  const maxPrs = opts.maxPrsPerRepo ?? 1500;
  const pageSize = opts.pageSize ?? 25;
  const reserve = opts.reserve ?? 100;
  mkdirSync(join(opts.dir, "prs"), { recursive: true });

  const state = loadState(opts.dir);

  const guard = async (res: unknown) => {
    const rl = obj(obj(obj(res).data).rateLimit);
    if (typeof rl.remaining === "number" && rl.remaining < reserve && str(rl.resetAt)) {
      const wait = Math.max(0, new Date(str(rl.resetAt)).getTime() - now().getTime()) + 1000;
      log(`rate limit low (${rl.remaining}); sleeping ${Math.round(wait / 1000)}s`);
      await sleep(wait);
    }
  };

  const call = async (query: string, vars: Record<string, string | number | null>): Promise<unknown> => {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await gh(query, vars);
        const errs = arr(obj(res).errors);
        if (errs.length > 0 && !obj(res).data) throw new Error(str(obj(errs[0]).message) || "graphql error");
        await guard(res);
        return res;
      } catch (e) {
        if (attempt >= 4) throw e;
        const wait = 2000 * 2 ** attempt;
        log(`gh error (${(e as Error).message.slice(0, 120)}); retry in ${wait}ms`);
        await sleep(wait);
      }
    }
  };

  if (opts.repos?.length) {
    for (const r of opts.repos) if (!state.repos.includes(r)) state.repos.push(r);
  } else if (state.repos.length === 0) {
    state.repos = await discoverRepos({ call, now, log, maxRepos: opts.maxRepos ?? 40, minMergedPrs: opts.minMergedPrs ?? 1500, skip: new Set(opts.skipRepos ?? []) });
  }
  saveState(opts.dir, state);

  let stop = false;
  let stoppedEarly = false;

  const collectRepo = async (repo: string): Promise<void> => {
    const prog = (state.progress[repo] ??= { cursor: null, done: false, prs: 0 });
    // A repo that stopped at the PR cap (not because it ran out of PRs) resumes when the cap is raised.
    if ((prog.done && (prog.exhausted || prog.prs >= maxPrs)) || stop) return;
    prog.done = false;
    const [owner, name] = repo.split("/");
    if (!owner || !name) return;
    let n = pageSize;
    let failures = 0;
    try {
      while (prog.prs < maxPrs && !stop) {
        let res: unknown;
        try {
          res = await call(PR_PAGE, { owner, name, cursor: prog.cursor, n });
        } catch (e) {
          // Heavy pages can time out server-side: halve the page and try again before giving up.
          if (n > 5 && failures < 3) {
            failures++;
            n = Math.max(5, Math.floor(n / 2));
            log(`${repo}: page failed (${(e as Error).message.slice(0, 80)}); retrying with ${n} PRs/page`);
            continue;
          }
          throw e;
        }
        const conn = obj(obj(obj(obj(res).data).repository).pullRequests);
        const records = arr(conn.nodes)
          .map((x) => parsePrNode(repo, x))
          .filter((r): r is PrRecord => r !== null);
        if (records.length > 0) {
          appendFileSync(prFile(opts.dir, repo), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
        }
        prog.prs += arr(conn.nodes).length;
        const info = obj(conn.pageInfo);
        prog.cursor = str(info.endCursor) || null;
        delete prog.error;
        if (!info.hasNextPage) {
          prog.done = true;
          prog.exhausted = true;
          break;
        }
        saveState(opts.dir, state);
      }
      if (prog.prs >= maxPrs) prog.done = true;
    } catch (e) {
      prog.error = (e as Error).message.slice(0, 200);
      log(`${repo}: giving up for now (${prog.error})`);
    }
    saveState(opts.dir, state);
    const q = countQualifying(opts.dir, minReviews, minMinority);
    log(`${repo}: ${prog.prs} PRs; ${q} reviewers with ≥${minReviews} reviews and ≥${minMinority} not_approved`);
    if (q >= target) {
      stop = true;
      stoppedEarly = true;
    }
  };

  // Repo-level worker pool.
  // An explicit --repos list is the work list (in that order); otherwise everything saved in state.
  const queue = opts.repos?.length ? [...opts.repos] : [...state.repos];
  const worker = async () => {
    for (let repo = queue.shift(); repo !== undefined; repo = queue.shift()) await collectRepo(repo);
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency ?? 1) }, worker));

  return {
    repos: Object.values(state.progress).filter((p) => p.done).length,
    prs: Object.values(state.progress).reduce((s, p) => s + p.prs, 0),
    qualifyingReviewers: countQualifying(opts.dir, minReviews, minMinority),
    stoppedEarly,
  };
}

/** Active (pushed in the last 30 days) repos across languages, most merged PRs first. */
async function discoverRepos(a: {
  call: (q: string, v: Record<string, string | number | null>) => Promise<unknown>;
  now: () => Date;
  log: (m: string) => void;
  maxRepos: number;
  minMergedPrs: number;
  skip: Set<string>;
}): Promise<string[]> {
  const since = new Date(a.now().getTime() - 30 * 86400_000).toISOString().slice(0, 10);
  const found = new Map<string, number>();
  for (const lang of DISCOVERY_LANGS) {
    try {
      const res = await a.call(REPO_SEARCH, { q: `stars:>1500 language:${lang} pushed:>${since} archived:false sort:stars` });
      for (const node of arr(obj(obj(obj(res).data).search).nodes).map(obj)) {
        const name = str(node.nameWithOwner);
        const merged = num(obj(node.pullRequests).totalCount);
        if (name && merged >= a.minMergedPrs && !a.skip.has(name)) found.set(name, merged);
      }
    } catch (e) {
      a.log(`discovery: ${lang} failed (${(e as Error).message.slice(0, 80)})`);
    }
  }
  const repos = [...found].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).slice(0, a.maxRepos).map(([r]) => r);
  a.log(`discovered ${found.size} active repos with ≥${a.minMergedPrs} merged PRs; scanning the top ${repos.length}`);
  return repos;
}
