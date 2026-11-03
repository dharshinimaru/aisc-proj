import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODEX_HOOK_EVENTS,
  backupPath,
  install,
  personifyCommand,
  readCodexHooksFlag,
  setCodexHooksFlag,
  uninstall,
} from "../src/daemon/install/codex.js";

const REAL_CODEX = join(homedir(), ".codex");

function snapshotReal(): { exists: boolean; entries?: string[] } {
  if (!existsSync(REAL_CODEX)) return { exists: false };
  // Only record names + mtimes of config.toml / hooks.json if present — never read contents
  // of a real Codex dir beyond existence, to stay off credentials/auth files.
  const entries: string[] = [];
  for (const name of ["config.toml", "hooks.json"]) {
    const p = join(REAL_CODEX, name);
    if (!existsSync(p)) continue;
    const st = statSync(p);
    entries.push(`${name}:${st.mtimeMs}:${st.size}`);
  }
  return { exists: true, entries };
}

function expectRealUnchanged(before: ReturnType<typeof snapshotReal>): void {
  expect(snapshotReal()).toEqual(before);
}

function tmpDir(): string {
  const dir = join(
    tmpdir(),
    `personify-codex-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("install/uninstall Codex configDir", () => {
  const dirs: string[] = [];
  const realBefore = snapshotReal();

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    expectRealUnchanged(realBefore);
  });

  function freshDir(): string {
    const dir = tmpDir();
    dirs.push(dir);
    return dir;
  }

  it("creates config.toml with [features] codex_hooks = true and a nested hooks.json", () => {
    const dir = freshDir();
    install(dir);
    const toml = readFileSync(join(dir, "config.toml"), "utf8");
    expect(toml).toContain("[features]");
    expect(toml).toMatch(/codex_hooks\s*=\s*true/);
    expect(readCodexHooksFlag(toml)).toBe(true);

    const doc = JSON.parse(readFileSync(join(dir, "hooks.json"), "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string }> }>>;
    };
    for (const event of CODEX_HOOK_EVENTS) {
      expect(doc.hooks[event]).toEqual([
        { hooks: [{ type: "command", command: `personify-hook codex ${event}` }] },
      ]);
    }
  });

  it("personifyCommand matches the installed command exactly", () => {
    expect(personifyCommand("PreToolUse")).toBe("personify-hook codex PreToolUse");
  });

  it("preserves comments, other sections, and existing feature keys", () => {
    const dir = freshDir();
    writeFileSync(
      join(dir, "config.toml"),
      [
        "# user config",
        'model = "gpt-5"',
        "",
        "[features]",
        "shell_tool = true",
        "",
        "[history]",
        "max_bytes = 1024",
        "",
      ].join("\n"),
    );
    install(dir);
    const toml = readFileSync(join(dir, "config.toml"), "utf8");
    expect(toml).toContain("# user config");
    expect(toml).toContain('model = "gpt-5"');
    expect(toml).toContain("shell_tool = true");
    expect(toml).toContain("max_bytes = 1024");
    expect(toml).toMatch(/codex_hooks\s*=\s*true/);
  });

  it("flips an existing codex_hooks = false to true", () => {
    const dir = freshDir();
    writeFileSync(join(dir, "config.toml"), "[features]\ncodex_hooks = false\n");
    install(dir);
    expect(readCodexHooksFlag(readFileSync(join(dir, "config.toml"), "utf8"))).toBe(true);
  });

  it("keeps existing matcher groups and appends a personify group", () => {
    const dir = freshDir();
    writeFileSync(
      join(dir, "hooks.json"),
      JSON.stringify({
        description: "team hooks",
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [{ type: "command", command: "python3 policy.py" }],
            },
          ],
        },
      }),
    );
    install(dir);
    const doc = JSON.parse(readFileSync(join(dir, "hooks.json"), "utf8")) as {
      description: string;
      hooks: Record<string, unknown[]>;
    };
    expect(doc.description).toBe("team hooks");
    expect(doc.hooks.PreToolUse).toEqual([
      { matcher: "Bash", hooks: [{ type: "command", command: "python3 policy.py" }] },
      { hooks: [{ type: "command", command: "personify-hook codex PreToolUse" }] },
    ]);
  });

  it("is idempotent: a second install does not duplicate personify groups", () => {
    const dir = freshDir();
    install(dir);
    install(dir);
    const hooks = JSON.parse(readFileSync(join(dir, "hooks.json"), "utf8")).hooks as Record<
      string,
      unknown[]
    >;
    for (const event of CODEX_HOOK_EVENTS) {
      expect(hooks[event]).toHaveLength(1);
    }
  });

  it("backs up both original files once", () => {
    const dir = freshDir();
    const configPath = join(dir, "config.toml");
    const hooksPath = join(dir, "hooks.json");
    writeFileSync(configPath, "[features]\nshell_tool = true\n");
    writeFileSync(hooksPath, JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: "keep.py" }] }] } }));
    install(dir);

    expect(readFileSync(backupPath(configPath), "utf8")).toBe("[features]\nshell_tool = true\n");
    expect(JSON.parse(readFileSync(backupPath(hooksPath), "utf8"))).toEqual({
      hooks: { Stop: [{ hooks: [{ command: "keep.py" }] }] },
    });

    writeFileSync(backupPath(configPath), "MUST-NOT-OVERWRITE");
    install(dir);
    expect(readFileSync(backupPath(configPath), "utf8")).toBe("MUST-NOT-OVERWRITE");
  });

  it("does not create backups when the files are new", () => {
    const dir = freshDir();
    install(dir);
    expect(existsSync(backupPath(join(dir, "config.toml")))).toBe(false);
    expect(existsSync(backupPath(join(dir, "hooks.json")))).toBe(false);
  });

  it("uninstall removes only personify groups and restores codex_hooks = false", () => {
    const dir = freshDir();
    writeFileSync(join(dir, "config.toml"), "[features]\ncodex_hooks = false\nshell_tool = true\n");
    writeFileSync(
      join(dir, "hooks.json"),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: "keep.py" }] }],
        },
      }),
    );
    install(dir);
    uninstall(dir);

    const toml = readFileSync(join(dir, "config.toml"), "utf8");
    expect(readCodexHooksFlag(toml)).toBe(false);
    expect(toml).toContain("shell_tool = true");

    const doc = JSON.parse(readFileSync(join(dir, "hooks.json"), "utf8"));
    expect(doc.hooks.Stop).toEqual([{ hooks: [{ type: "command", command: "keep.py" }] }]);
    expect(JSON.stringify(doc)).not.toContain("personify-hook");
  });

  it("uninstall of a dir we created drops the flag and personify entries", () => {
    const dir = freshDir();
    install(dir);
    uninstall(dir);
    expect(existsSync(join(dir, "config.toml"))).toBe(false);
    const doc = JSON.parse(readFileSync(join(dir, "hooks.json"), "utf8"));
    expect(doc.hooks).toEqual({});
  });

  it("uninstall is a no-op when the directory is empty", () => {
    const dir = freshDir();
    expect(() => uninstall(dir)).not.toThrow();
  });

  it("throws when configDir is empty", () => {
    expect(() => install("")).toThrow(/configDir/);
    expect(() => uninstall("")).toThrow(/configDir/);
  });

  it("throws on invalid hooks.json rather than overwriting", () => {
    const dir = freshDir();
    const hooksPath = join(dir, "hooks.json");
    writeFileSync(hooksPath, "{not json");
    expect(() => install(dir)).toThrow();
    expect(readFileSync(hooksPath, "utf8")).toBe("{not json");
  });

  it("never uses ~/.codex as an implicit default", () => {
    expect(install.length).toBe(1);
    expect(uninstall.length).toBe(1);
  });

  it("setCodexHooksFlag does not swallow a following table", () => {
    const out = setCodexHooksFlag("[features]\nshell = true\n\n[history]\nn = 1\n", true);
    expect(out).toContain("shell = true");
    expect(out).toContain("[history]");
    expect(out.indexOf("codex_hooks = true")).toBeLessThan(out.indexOf("[history]"));
  });
});
