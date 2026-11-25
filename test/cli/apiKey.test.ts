import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { apiKeyStep, keyCommand, keyStatusLines, promptForKey } from "../../src/cli/apiKey.js";
import type { DaemonControl } from "../../src/cli/daemonControl.js";
import { runInit } from "../../src/cli/init.js";
import { scriptedPrompter } from "../../src/cli/io.js";
import { checkAnthropicKey, maskKey, removeAnthropicKey, resolveAnthropicKey, saveAnthropicKey } from "../../src/sdk/anthropicKey.js";
import { loadConfig } from "../../src/sdk/config.js";
import { matchRedLine } from "../../src/engine/redLines.js";
import { makeRepo, projectDirFor, tempHome } from "./helpers.js";

const KEY = "sk-ant-api03-" + "a".repeat(40) + "WXYZ";
const KEY2 = "sk-ant-api03-" + "b".repeat(40) + "QRST";
let t: ReturnType<typeof tempHome>;
afterEach(() => t?.cleanup());
const noEnv = {} as NodeJS.ProcessEnv;
const mode = (p: string) => statSync(p).mode & 0o777;

describe("anthropic key storage", () => {
  it("saves with 0600, keeps other config lines, resolves env first, removes cleanly", () => {
    t = tempHome();
    const dir = t.env.personifyDir;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config"), "PERSONIFY_API_URL=http://127.0.0.1:8787\nPERSONIFY_API_KEY=agk_x\nANTHROPIC_API_KEY=old\n", { mode: 0o600 });
    saveAnthropicKey(KEY, { dir });
    const text = readFileSync(join(dir, "config"), "utf8");
    expect(text).toContain("PERSONIFY_API_URL=http://127.0.0.1:8787");
    expect(text.match(/ANTHROPIC_API_KEY=/g)).toHaveLength(1);
    expect(mode(join(dir, "config"))).toBe(0o600);
    expect(loadConfig({ dir, env: noEnv })?.apiKey).toBe("agk_x"); // the SDK config still loads
    expect(resolveAnthropicKey({ dir, env: noEnv })).toEqual({ key: KEY, source: "config" });
    expect(resolveAnthropicKey({ dir, env: { ANTHROPIC_API_KEY: KEY2 } as NodeJS.ProcessEnv })).toEqual({ key: KEY2, source: "env" });
    removeAnthropicKey({ dir });
    expect(resolveAnthropicKey({ dir, env: noEnv })).toBeNull();
    expect(readFileSync(join(dir, "config"), "utf8")).toContain("PERSONIFY_API_KEY=agk_x");
  });

  it("ignores a config readable by others, creates the dir 0700, and rejects non-keys", () => {
    t = tempHome();
    const dir = join(t.home, "fresh", ".personify");
    saveAnthropicKey(KEY, { dir });
    expect(mode(dir)).toBe(0o700);
    chmodSync(join(dir, "config"), 0o644);
    expect(resolveAnthropicKey({ dir, env: noEnv })).toBeNull();
    expect(keyStatusLines({ ...t.env, personifyDir: dir }, noEnv).join("\n")).toMatch(/readable by other users/);
    saveAnthropicKey(KEY, { dir }); // re-saving tightens it again
    expect(mode(join(dir, "config"))).toBe(0o600);
    expect(() => saveAnthropicKey("hello world", { dir })).toThrow(/Anthropic API key/);
  });

  it("masks keys and checks them with one request", async () => {
    expect(maskKey(KEY)).toBe("sk-ant-…WXYZ");
    expect(maskKey(KEY)).not.toContain("aaaa");
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const f = (status: number) => async (url: string, init: { headers: Record<string, string> }) => (calls.push({ url, headers: init.headers }), { status });
    expect(await checkAnthropicKey(KEY, f(200) as never)).toBe("ok");
    expect(await checkAnthropicKey(KEY, f(401) as never)).toBe("invalid");
    expect(await checkAnthropicKey(KEY, f(529) as never)).toBe("unreachable");
    expect(await checkAnthropicKey(KEY, (async () => { throw new Error("offline"); }) as never)).toBe("unreachable");
    expect(calls[0]!.url).toMatch(/^https:\/\/api\.anthropic\.com\//);
    expect(calls[0]!.headers["x-api-key"]).toBe(KEY);
  });
});

describe("personify key", () => {
  it("prompts, rejects bad and refused keys, saves a good one, never prints it", async () => {
    t = tempHome();
    const io = scriptedPrompter(["not-a-key", KEY2, KEY]);
    const check = async (k: string) => (k === KEY2 ? "invalid" as const : "ok" as const);
    expect(await promptForKey(io, t.env, check)).toBe(true);
    const out = io.out.join("\n");
    expect(out).toMatch(/doesn't look like/);
    expect(out).toMatch(/rejected/);
    expect(out).toMatch(/Key saved/);
    expect(out).not.toContain(KEY);
    expect(resolveAnthropicKey({ dir: t.env.personifyDir, env: noEnv })?.key).toBe(KEY);
  });

  it("saves unchecked when Anthropic can't be reached, and Enter skips", async () => {
    t = tempHome();
    expect(await promptForKey(scriptedPrompter([""]), t.env)).toBe(false);
    const io = scriptedPrompter([KEY]);
    expect(await promptForKey(io, t.env, async () => "unreachable")).toBe(true);
    expect(io.out.join("\n")).toMatch(/saved unchecked/);
  });

  it("refuses a key on the command line, shows status, removes", async () => {
    t = tempHome();
    const never = () => { throw new Error("should not prompt"); };
    expect((await keyCommand(["set", KEY], t.env, never)).code).toBe(1);
    saveAnthropicKey(KEY, { dir: t.env.personifyDir });
    const status = keyStatusLines(t.env, noEnv).join("\n");
    expect(status).toMatch(/set \(sk-ant-…WXYZ, from ~\/\.personify\/config\)/);
    expect(status).not.toContain(KEY);
    expect((await keyCommand(["remove"], t.env, never)).code).toBe(0);
    expect(keyStatusLines(t.env, noEnv).join("\n")).toMatch(/not set/);
  });

  it("the init step says when a key is already there and does not ask", async () => {
    t = tempHome();
    const io = scriptedPrompter([]);
    await apiKeyStep(io, t.env, undefined, { ANTHROPIC_API_KEY: KEY } as NodeJS.ProcessEnv);
    expect(io.out.join("\n")).toMatch(/found \(sk-ant-…WXYZ\)/);
    expect(io.out.some((l) => l.startsWith("Paste"))).toBe(false);
  });

  it("init asks for a key when a repo is included and none is set; Enter skips and init completes", async () => {
    t = tempHome();
    const repo = makeRepo(t.home, "app");
    mkdirSync(join(t.env.claudeProjectsDir, projectDirFor(repo)), { recursive: true });
    writeFileSync(join(t.env.claudeProjectsDir, projectDirFor(repo), "s1.jsonl"),
      JSON.stringify({ type: "user", sessionId: "s1", cwd: repo, timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "hi" } }) + "\n");
    mkdirSync(t.env.claudeDir, { recursive: true });
    writeFileSync(t.env.claudeSettingsPath, "{}");
    const daemon: DaemonControl = { async isUp() { return false; }, async start() { return { started: true }; }, async stop() { return { stopped: true }; } };
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      // consent y, repo 1, key: Enter (skip), red lines: Enter, connect: n
      const io = scriptedPrompter(["y", "1", "", "", "n"]);
      const r = await runInit({ io, env: t.env, daemon, pathVar: "" });
      expect(r.completed).toBe(true);
      const out = io.out.join("\n");
      expect(out).toMatch(/Paste your Anthropic API key/);
      expect(out).toMatch(/Skipped\. Add one later with `personify key set`/);
    } finally {
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
    }
  });
});

describe("credential red line", () => {
  it("covers personify's own data dir", () => {
    expect(matchRedLine({ description: "Bash: cat ~/.personify/config" })).toEqual({ matched: true, rule: "personify_dir" });
    expect(matchRedLine({ description: "Bash: personify status" }).matched).toBe(false);
  });
});
