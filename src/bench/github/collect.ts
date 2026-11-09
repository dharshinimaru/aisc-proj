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
import type { CollectState, PrRecord } from "./types.js";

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
  /** A qualifying reviewer also needs this many CHANGES_REQUESTED, else their labels are all one class. */
  minChangesRequested?: number;
  maxPrsPerRepo?: number;
  maxRepos?: number;
  pageSize?: number;
  /** Sleep until reset when fewer than this many points remain. */
  reserve?: number;
}

const REPO_SEARCH = `query($q:String!){
  rateLimit{remaining resetAt}
  search(query:$q,type:REPOSITORY,first:100){nodes{... on Repository{nameWithOwner}}}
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
        reviews(first:30){nodes{state submittedAt author{login __typename}}}
      }
    }
  }
}`;

// ── Parsing (defensive: GraphQL nodes can be null for deleted users, etc.) ──

type Obj = Record<string, unknown>;
const obj = (x: unknown): Obj => (x && typeof x === "object" ? (x as Obj) : {});
const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const str = (x: unknown): string => (typeof x === "string" ? x : "");
const num = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) ? x : 0);

const isBot = (a: Obj): boolean => str(a.__typename) === "Bot" || /(\[bot\]|-bot)$/i.test(str(a.login));

export function summarize(body: string, max = 280): string {
  const s = body.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function parsePrNode(repo: string, node: unknown): PrRecord | null {
  const n = obj(node);
  const author = obj(n.author);
  const authorLogin = str(author.login);
  if (!n.number || !str(n.createdAt)) return null;
  const seen = new Set<string>();
  const reviews: PrRecord["reviews"] = [];
  const raw = arr(obj(n.reviews).nodes)
    .map(obj)
    .filter((r) => str(r.submittedAt))
    .sort((a, b) => str(a.submittedAt).localeCompare(str(b.submittedAt)));
  for (const r of raw) {
    const state = str(r.state);
    if (state !== "APPROVED" && state !== "CHANGES_REQUESTED") continue;
    const who = obj(r.author);
    const login = str(who.login);
    if (!login || isBot(who) || login === authorLogin) continue;
    if (seen.has(login)) continue; // first decisive verdict per reviewer per PR
    seen.add(login);
    reviews.push({ reviewer: login, state, submittedAt: str(r.submittedAt) });
  }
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
  const minCr = opts.minChangesRequested ?? 10;
  const maxPrs = opts.maxPrsPerRepo ?? 1500;
  const pageSize = opts.pageSize ?? 50;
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
    const since = new Date(now().getTime() - 30 * 86400_000).toISOString().slice(0, 10);
    const res = await call(REPO_SEARCH, { q: `stars:>3000 pushed:>${since} archived:false sort:stars` });
    const names = arr(obj(obj(obj(res).data).search).nodes)
      .map((n) => str(obj(n).nameWithOwner))
      .filter(Boolean);
    state.repos = names.slice(0, opts.maxRepos ?? 100);
    log(`discovered ${state.repos.length} repos`);
  }
  saveState(opts.dir, state);

  let stoppedEarly = false;
  for (const repo of state.repos) {
    const prog = (state.progress[repo] ??= { cursor: null, done: false, prs: 0 });
    if (prog.done) continue;
    const [owner, name] = repo.split("/");
    if (!owner || !name) continue;
    try {
      while (prog.prs < maxPrs) {
        const res = await call(PR_PAGE, { owner, name, cursor: prog.cursor, n: pageSize });
        const conn = obj(obj(obj(obj(res).data).repository).pullRequests);
        const records = arr(conn.nodes)
          .map((n) => parsePrNode(repo, n))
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
    const q = countQualifying(opts.dir, minReviews, minCr);
    log(`${repo}: ${prog.prs} PRs; ${q} reviewers with ≥${minReviews} reviews (≥${minCr} changes-requested)`);
    if (q >= target) {
      stoppedEarly = true;
      break;
    }
  }

  return {
    repos: Object.values(state.progress).filter((p) => p.done).length,
    prs: Object.values(state.progress).reduce((s, p) => s + p.prs, 0),
    qualifyingReviewers: countQualifying(opts.dir, minReviews, minCr),
    stoppedEarly,
  };
}
