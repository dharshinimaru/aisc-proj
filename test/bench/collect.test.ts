import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { collect, isSubstantive, parsePrNode, prFile, type GraphqlRunner } from "../../src/bench/github/collect.js";
import { loadPrRecords, reviewerHistories, toEvents } from "../../src/bench/github/dataset.js";

const tmp = () => mkdtempSync(join(tmpdir(), "bench-"));

function pr(n: number, reviews: { who: string; state: string; at: string; bot?: boolean }[], author = "alice") {
  return {
    number: n,
    title: `PR ${n}`,
    bodyText: "Fixes\n\n  a bug   in the thing ".repeat(3),
    additions: 10 * n,
    deletions: n,
    changedFiles: n,
    authorAssociation: "MEMBER",
    createdAt: `2026-01-${String(n).padStart(2, "0")}T00:00:00Z`,
    author: { login: author, __typename: "User" },
    labels: { nodes: [{ name: "bug" }] },
    reviews: {
      nodes: reviews.map((r) => ({
        state: r.state,
        submittedAt: r.at,
        author: { login: r.who, __typename: r.bot ? "Bot" : "User" },
      })),
    },
  };
}

/** Fake gh: serves `pages` per repo in order, 2 PRs per page; counts calls. */
function fakeGh(pagesByRepo: Record<string, unknown[][]>, opts: { failAfter?: number; remaining?: number } = {}) {
  const calls: { owner?: string; name?: string; cursor?: string | null }[] = [];
  const gh: GraphqlRunner = async (query, vars) => {
    if (opts.failAfter !== undefined && calls.length >= opts.failAfter) throw new Error("boom");
    const rateLimit = { remaining: opts.remaining ?? 5000, resetAt: "2026-01-01T00:00:10Z" };
    if (query.includes("search(")) {
      return { data: { rateLimit, search: { nodes: Object.keys(pagesByRepo).map((r) => ({ nameWithOwner: r, pullRequests: { totalCount: 2000 } })) } } };
    }
    calls.push({ owner: vars.owner as string, name: vars.name as string, cursor: vars.cursor as string | null });
    const pages = pagesByRepo[`${vars.owner}/${vars.name}`] ?? [];
    const idx = vars.cursor ? Number(vars.cursor) : 0;
    return {
      data: {
        rateLimit,
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: idx + 1 < pages.length, endCursor: String(idx + 1) },
            nodes: pages[idx] ?? [],
          },
        },
      },
    };
  };
  return { gh, calls };
}

describe("parsePrNode", () => {
  it("keeps APPROVED / CHANGES_REQUESTED / COMMENTED, drops bots, self-reviews and other states", () => {
    const rec = parsePrNode(
      "o/r",
      pr(3, [
        { who: "bob", state: "CHANGES_REQUESTED", at: "2026-01-03T01:00:00Z" },
        { who: "bob", state: "APPROVED", at: "2026-01-03T05:00:00Z" },
        { who: "alice", state: "APPROVED", at: "2026-01-03T02:00:00Z" }, // self
        { who: "ci", state: "APPROVED", at: "2026-01-03T02:00:00Z", bot: true },
        { who: "carol", state: "DISMISSED", at: "2026-01-03T02:00:00Z" },
        { who: "dave", state: "COMMENTED", at: "2026-01-03T03:00:00Z" },
      ]),
    )!;
    expect(rec.reviews.map((r) => [r.reviewer, r.state])).toEqual([
      ["bob", "CHANGES_REQUESTED"],
      ["dave", "COMMENTED"],
      ["bob", "APPROVED"],
    ]);
    expect(rec.labels).toEqual(["bug"]);
    expect(rec.summary).not.toMatch(/\s{2}/);
    expect(rec.summary.length).toBeLessThanOrEqual(280);
  });
  it("flags COMMENTED reviews as substantive from inline comments or body, not pleasantries", () => {
    const node = pr(1, []);
    const rv = (body: string, comments: string[]) => ({
      state: "COMMENTED",
      submittedAt: "2026-01-01T01:00:00Z",
      bodyText: body,
      author: { login: "bob", __typename: "User" },
      comments: { nodes: comments.map((c) => ({ bodyText: c })) },
    });
    node.reviews.nodes = [
      rv("", ["This loop is O(n^2); please use a Set here."]),
      rv("LGTM, thanks!", []),
      rv("", ["nit"]),
      rv("Overall direction is fine but the error handling needs to change before merge.", []),
    ] as never;
    expect(parsePrNode("o/r", node)!.reviews.map((r) => r.substantive)).toEqual([true, false, false, true]);
    expect(isSubstantive("")).toBe(false);
  });
  it("keeps non-merge commit authoredDates sorted, dropping merge commits", () => {
    const node = { ...pr(1, []), commits: { nodes: [
      { commit: { authoredDate: "2026-01-05T00:00:00Z", messageHeadline: "Fix the thing" } },
      { commit: { authoredDate: "2026-01-02T00:00:00Z", messageHeadline: "Add tests" } },
      { commit: { authoredDate: "2026-01-06T00:00:00Z", messageHeadline: "Merge branch 'main' into feature" } },
    ] } };
    expect(parsePrNode("o/r", node)!.commitDates).toEqual(["2026-01-02T00:00:00Z", "2026-01-05T00:00:00Z"]);
  });
  it("tolerates null nodes and deleted authors", () => {
    expect(parsePrNode("o/r", null)).toBeNull();
    const rec = parsePrNode("o/r", { ...pr(1, []), author: null, reviews: { nodes: [{ state: "APPROVED", submittedAt: "x", author: null }] } });
    expect(rec?.reviews).toEqual([]);
  });
});

describe("collect", () => {
  const rv = (who: string, state: string, d: number) => ({ who, state, at: `2026-02-${String(d).padStart(2, "0")}T00:00:00Z` });
  const pages = {
    "o/r": [
      [pr(1, [rv("bob", "APPROVED", 1)]), pr(2, [rv("bob", "CHANGES_REQUESTED", 2)])],
      [pr(3, [rv("bob", "APPROVED", 3)]), pr(4, [rv("bob", "APPROVED", 4)])],
    ],
  };

  it("discovers repos, pages through PRs, and writes cache + state", async () => {
    const dir = tmp();
    const { gh, calls } = fakeGh(pages);
    const res = await collect({ dir, gh, sleep: async () => {}, minReviews: 4, minMinority: 0, targetReviewers: 1 });
    expect(calls).toHaveLength(2);
    expect(res).toMatchObject({ repos: 1, prs: 4, qualifyingReviewers: 1 });
    const events = toEvents(loadPrRecords(dir));
    expect(events).toHaveLength(4);
    const hist = reviewerHistories(events, 4).get("bob")!;
    expect(hist.map((e) => e.label)).toEqual(["approved", "not_approved", "approved", "approved"]);
    expect(readFileSync(join(dir, "state.json"), "utf8")).toContain('"done": true');
  });

  it("resumes from the saved cursor after a failure without refetching or duplicating", async () => {
    const dir = tmp();
    const first = fakeGh(pages, { failAfter: 1 });
    await collect({ dir, gh: first.gh, sleep: async () => {}, minReviews: 99 });
    expect(first.calls).toHaveLength(1); // page 0 done, page 1 failed past retries
    expect(loadPrRecords(dir)).toHaveLength(2);

    const second = fakeGh(pages);
    await collect({ dir, gh: second.gh, sleep: async () => {}, minReviews: 99 });
    expect(second.calls.map((c) => c.cursor)).toEqual(["1"]); // only the missing page
    expect(loadPrRecords(dir).map((p) => p.number)).toEqual([1, 2, 3, 4]);
    expect(readFileSync(prFile(dir, "o/r"), "utf8").trim().split("\n")).toHaveLength(4);
  });

  it("sleeps until the rate limit resets when remaining is low", async () => {
    const sleeps: number[] = [];
    const { gh } = fakeGh(pages, { remaining: 3 });
    await collect({
      dir: tmp(),
      gh,
      sleep: async (ms) => void sleeps.push(ms),
      now: () => new Date("2026-01-01T00:00:00Z"),
      minReviews: 99,
    });
    expect(sleeps.length).toBeGreaterThan(0);
    expect(sleeps[0]).toBe(11_000); // 10s to resetAt + 1s slack
  });

  it("stops early once enough reviewers qualify", async () => {
    const dir = tmp();
    const { gh, calls } = fakeGh({ "o/a": pages["o/r"]!, "o/b": pages["o/r"]! });
    const res = await collect({ dir, gh, sleep: async () => {}, minReviews: 4, minMinority: 0, targetReviewers: 1 });
    expect(res.stoppedEarly).toBe(true);
    expect(new Set(calls.map((c) => c.name))).toEqual(new Set(["a"]));
  });

  it("respects maxPrsPerRepo", async () => {
    const { gh, calls } = fakeGh(pages);
    await collect({ dir: tmp(), gh, sleep: async () => {}, maxPrsPerRepo: 2, pageSize: 2, minReviews: 99 });
    expect(calls).toHaveLength(1);
  });
});

describe("minMinority", () => {
  it("excludes all-approve reviewers from histories and from the early-stop count", () => {
    const mk = (who: string, label: "approved" | "not_approved", i: number) => ({
      reviewer: who,
      ts: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00Z`,
      label,
      pr: { repo: "o/r", number: i, title: "t", summary: "", additions: 1, deletions: 1, changedFiles: 1, authorAssociation: "NONE", labels: [] },
    });
    const events = [
      ...Array.from({ length: 6 }, (_, i) => mk("always-approves", "approved", i)),
      ...Array.from({ length: 6 }, (_, i) => mk("mixed", i < 2 ? "not_approved" : "approved", i)),
    ];
    expect([...reviewerHistories(events, 5).keys()]).toEqual(["always-approves", "mixed"]);
    expect([...reviewerHistories(events, 5, 2).keys()]).toEqual(["mixed"]);
  });
});

describe("deepening", () => {
  const rv = (who: string, state: string, d: number) => ({ who, state, at: `2026-02-${String(d).padStart(2, "0")}T00:00:00Z` });
  const pages = {
    "o/r": [
      [pr(1, [rv("bob", "APPROVED", 1)]), pr(2, [rv("bob", "APPROVED", 2)])],
      [pr(3, [rv("bob", "APPROVED", 3)]), pr(4, [rv("bob", "APPROVED", 4)])],
    ],
  };
  it("resumes a repo that stopped at the PR cap once the cap is raised, and then stays done", async () => {
    const dir = tmp();
    const first = fakeGh(pages);
    await collect({ dir, gh: first.gh, sleep: async () => {}, repos: ["o/r"], maxPrsPerRepo: 2, pageSize: 2, minMinority: 0 });
    expect(first.calls).toHaveLength(1);
    const second = fakeGh(pages);
    await collect({ dir, gh: second.gh, sleep: async () => {}, repos: ["o/r"], maxPrsPerRepo: 10, pageSize: 2, minMinority: 0 });
    expect(second.calls.map((c) => c.cursor)).toEqual(["1"]);
    expect(loadPrRecords(dir).map((p) => p.number)).toEqual([1, 2, 3, 4]);
    const third = fakeGh(pages);
    await collect({ dir, gh: third.gh, sleep: async () => {}, repos: ["o/r"], maxPrsPerRepo: 10, pageSize: 2, minMinority: 0 });
    expect(third.calls).toHaveLength(0); // exhausted, not just capped
  });
  it("a torn final line from an in-flight append is ignored by the loader", () => {
    const dir = tmp();
    const rec = parsePrNode("o/r", pr(1, [rv("bob", "APPROVED", 1)]))!;
    mkdirSync(join(dir, "prs"));
    writeFileSync(join(dir, "prs", "o__r.jsonl"), `${JSON.stringify(rec)}\n{"repo":"o/r","num`);
    expect(loadPrRecords(dir)).toHaveLength(1);
  });
});

describe("skipRepos (second scan takes the next repos in the same ranking)", () => {
  it("discovery excludes the skipped repos and keeps the merged-PR ordering", async () => {
    const dir = tmp();
    const ranking: Record<string, number> = { "a/top": 9000, "b/second": 8000, "c/third": 7000, "d/fourth": 6000 };
    const gh: GraphqlRunner = async (query, vars) => {
      if (query.includes("search(")) {
        return { data: { rateLimit: { remaining: 5000, resetAt: "2026-01-01T00:00:10Z" }, search: { nodes: Object.entries(ranking).map(([nameWithOwner, totalCount]) => ({ nameWithOwner, pullRequests: { totalCount } })) } } };
      }
      return { data: { rateLimit: { remaining: 5000, resetAt: "x" }, repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } };
    };
    await collect({ dir, gh, sleep: async () => {}, skipRepos: ["a/top", "b/second"], maxRepos: 5, minMinority: 0 });
    const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    expect(state.repos).toEqual(["c/third", "d/fourth"]);
  });
});
