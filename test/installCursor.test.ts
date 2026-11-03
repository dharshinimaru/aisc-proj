import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  CURSOR_HOOK_EVENTS,
  backupPath,
  install,
  personifyCommand,
  uninstall,
} from "../src/daemon/install/cursor.js";

const REAL_HOOKS = join(homedir(), ".cursor", "hooks.json");

function snapshotReal(): { exists: boolean; mtimeMs?: number; contents?: string } {
  if (!existsSync(REAL_HOOKS)) return { exists: false };
  const st = statSync(REAL_HOOKS);
  return { exists: true, mtimeMs: st.mtimeMs, contents: readFileSync(REAL_HOOKS, "utf8") };
}

function expectRealUnchanged(before: ReturnType<typeof snapshotReal>): void {
  const after = snapshotReal();
  expect(after.exists).toBe(before.exists);
  if (before.exists) {
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.contents).toBe(before.contents);
  }
}

function tmpHooksDir(): string {
  const dir = join(tmpdir(), `personify-cursor-hooks-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

describe("install/uninstall Cursor hooks.json", () => {
  const dirs: string[] = [];
  const realBefore = snapshotReal();

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    expectRealUnchanged(realBefore);
  });

  function freshPath(): string {
    const dir = tmpHooksDir();
    dirs.push(dir);
    return join(dir, "hooks.json");
  }

  it("creates a version-1 file with personify-hook cursor <event> for every event", () => {
    const path = freshPath();
    install(path);
    expect(existsSync(path)).toBe(true);
    const doc = readJson(path);
    expect(doc.version).toBe(1);
    const hooks = doc.hooks as Record<string, Array<{ command: string }>>;
    expect(Object.keys(hooks).sort()).toEqual([...CURSOR_HOOK_EVENTS].sort());
    for (const event of CURSOR_HOOK_EVENTS) {
      expect(hooks[event]).toEqual([{ command: `personify-hook cursor ${event}` }]);
    }
  });

  it("personifyCommand matches the installed command exactly", () => {
    expect(personifyCommand("preToolUse")).toBe("personify-hook cursor preToolUse");
  });

  it("keeps existing hooks and appends personify", () => {
    const path = freshPath();
    writeFileSync(
      path,
      JSON.stringify(
        {
          version: 1,
          hooks: {
            afterFileEdit: [{ command: ".cursor/hooks/format.sh", timeout: 10 }],
            beforeShellExecution: [{ command: "./hooks/block-git.sh", matcher: "git " }],
          },
        },
        null,
        2,
      ),
    );
    install(path);
    const hooks = (readJson(path).hooks as Record<string, Array<Record<string, unknown>>>);
    expect(hooks.afterFileEdit).toEqual([
      { command: ".cursor/hooks/format.sh", timeout: 10 },
      { command: "personify-hook cursor afterFileEdit" },
    ]);
    expect(hooks.beforeShellExecution).toEqual([
      { command: "./hooks/block-git.sh", matcher: "git " },
      { command: "personify-hook cursor beforeShellExecution" },
    ]);
  });

  it("is idempotent: a second install does not duplicate personify entries", () => {
    const path = freshPath();
    install(path);
    install(path);
    const hooks = readJson(path).hooks as Record<string, unknown[]>;
    for (const event of CURSOR_HOOK_EVENTS) {
      expect(hooks[event]).toHaveLength(1);
    }
  });

  it("backs up the original once and does not overwrite the backup on reinstall", () => {
    const path = freshPath();
    const original = { version: 1, hooks: { stop: [{ command: "keep-me" }] } };
    writeFileSync(path, JSON.stringify(original));
    install(path);
    const bak = backupPath(path);
    expect(existsSync(bak)).toBe(true);
    expect(JSON.parse(readFileSync(bak, "utf8"))).toEqual(original);

    const hooks = readJson(path).hooks as Record<string, Array<{ command: string }>>;
    expect(hooks.stop[0]).toEqual({ command: "keep-me" });
    writeFileSync(bak, "MUST-NOT-OVERWRITE");
    install(path);
    expect(readFileSync(bak, "utf8")).toBe("MUST-NOT-OVERWRITE");
  });

  it("does not create a backup when the file is new", () => {
    const path = freshPath();
    install(path);
    expect(existsSync(backupPath(path))).toBe(false);
  });

  it("uninstall removes only personify entries and leaves others", () => {
    const path = freshPath();
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        hooks: {
          afterFileEdit: [{ command: "format.sh" }],
          sessionStart: [{ command: "mine.sh" }],
        },
      }),
    );
    install(path);
    uninstall(path);
    const doc = readJson(path);
    expect(doc.version).toBe(1);
    const hooks = doc.hooks as Record<string, Array<{ command: string }>>;
    expect(hooks.afterFileEdit).toEqual([{ command: "format.sh" }]);
    expect(hooks.sessionStart).toEqual([{ command: "mine.sh" }]);
    expect(hooks.preToolUse).toBeUndefined();
    expect(JSON.stringify(doc)).not.toContain("personify-hook");
  });

  it("uninstall is a no-op when the file is missing", () => {
    const path = freshPath();
    expect(() => uninstall(path)).not.toThrow();
    expect(existsSync(path)).toBe(false);
  });

  it("uninstall of a file we created leaves version 1 and empty hooks", () => {
    const path = freshPath();
    install(path);
    uninstall(path);
    const doc = readJson(path);
    expect(doc.version).toBe(1);
    expect(doc.hooks).toEqual({});
  });

  it("wraps a single existing hook object into an array before merging", () => {
    const path = freshPath();
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        hooks: { stop: { command: "already.sh" } },
      }),
    );
    install(path);
    const hooks = readJson(path).hooks as Record<string, Array<{ command: string }>>;
    expect(hooks.stop).toEqual([
      { command: "already.sh" },
      { command: "personify-hook cursor stop" },
    ]);
  });

  it("preserves unknown top-level keys", () => {
    const path = freshPath();
    writeFileSync(path, JSON.stringify({ version: 1, extra: { keep: true }, hooks: {} }));
    install(path);
    const doc = readJson(path);
    expect(doc.extra).toEqual({ keep: true });
  });

  it("does not set failClosed on personify entries", () => {
    const path = freshPath();
    install(path);
    const hooks = readJson(path).hooks as Record<string, Array<Record<string, unknown>>>;
    for (const event of CURSOR_HOOK_EVENTS) {
      expect(hooks[event]![0]!.failClosed).toBeUndefined();
    }
  });

  it("throws when hooksPath is empty", () => {
    expect(() => install("")).toThrow(/hooksPath/);
    expect(() => uninstall("")).toThrow(/hooksPath/);
  });

  it("throws on invalid JSON rather than overwriting", () => {
    const path = freshPath();
    writeFileSync(path, "{not json");
    expect(() => install(path)).toThrow();
    expect(readFileSync(path, "utf8")).toBe("{not json");
  });

  it("never uses ~/.cursor/hooks.json as an implicit default", () => {
    expect(install.length).toBe(1);
    expect(uninstall.length).toBe(1);
  });
});
