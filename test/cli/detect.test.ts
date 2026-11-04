import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAuditLog } from "../../src/ingest/privacy/audit.js";
import { detect, findGitRoot, renderDetection } from "../../src/cli/detect.js";
import { makeRepo, tempHome, writeTranscript } from "./helpers.js";

let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());

describe("detect", () => {
  it("finds agents, counts transcripts per git repo, skips non-repos", async () => {
    t = tempHome();
    const { env, home } = t;
    mkdirSync(env.claudeDir, { recursive: true });
    mkdirSync(env.cursorDir, { recursive: true });
    const a = makeRepo(home, "alpha");
    const b = makeRepo(home, "beta");
    const plain = join(home, "scratch");
    mkdirSync(plain, { recursive: true });
    writeTranscript(env, "p1", "s1", a);
    writeTranscript(env, "p1", "s2", join(a, "src")); // subdir resolves to repo root
    mkdirSync(join(a, "src"), { recursive: true });
    writeTranscript(env, "p2", "s3", b);
    writeTranscript(env, "p3", "s4", plain);
    const audit = createAuditLog({ path: env.auditPath });
    const d = await detect(env, audit);
    expect(d.agents).toEqual({ claudeCode: true, cursor: true, codex: false });
    expect(d.claudeTranscripts).toBe(4);
    expect(d.repos.map((r) => [r.name, r.transcripts])).toEqual([["alpha", 2], ["beta", 1]]);
    expect(d.nonRepoTranscripts).toBe(1);
    expect(audit.read().filter((e) => e.kind === "file_read")).toHaveLength(4);
    expect(renderDetection(d, env).join("\n")).toContain("alpha");
  });

  it("handles a machine with nothing installed", async () => {
    t = tempHome();
    const d = await detect(t.env, createAuditLog({ path: t.env.auditPath }));
    expect(d.agents).toEqual({ claudeCode: false, cursor: false, codex: false });
    expect(d.repos).toEqual([]);
  });

  it("findGitRoot returns undefined outside a repo", () => {
    t = tempHome();
    expect(findGitRoot(t.home)).toBeUndefined();
  });
});
