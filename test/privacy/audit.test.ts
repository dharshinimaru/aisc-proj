import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as auditModule from "../../src/ingest/privacy/audit.js";
import { createAuditLog } from "../../src/ingest/privacy/audit.js";
import { ForbiddenPathError } from "../../src/ingest/privacy/forbidden.js";

let tmp: string;
let file: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "personify-audit-"));
  file = path.join(tmp, "audit.log");
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function rawLines(p = file): string[] {
  return fs.readFileSync(p, "utf8").split("\n").filter((l) => l.length > 0);
}

describe("logFileRead", () => {
  it("appends a JSONL file_read entry with an ISO timestamp", () => {
    const fixed = new Date("2026-11-03T10:20:30.000Z");
    const log = createAuditLog({ path: file, now: () => fixed });
    log.logFileRead(path.join(tmp, "project", "README.md"), "transcript-ingest");

    const lines = rawLines();
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]!);
    expect(entry).toEqual({
      ts: "2026-11-03T10:20:30.000Z",
      kind: "file_read",
      path: path.join(tmp, "project", "README.md"),
      purpose: "transcript-ingest",
    });
    expect(new Date(entry.ts).toISOString()).toBe(entry.ts);
  });

  it("throws ForbiddenPathError and appends a blocked_read entry for a forbidden path", () => {
    const log = createAuditLog({ path: file, now: () => new Date("2026-11-03T00:00:00.000Z") });
    // Path under the real home; it is never read, only checked.
    const blocked = path.join(os.homedir(), ".ssh/id_rsa");

    expect(() => log.logFileRead(blocked, "should-not-happen")).toThrow(ForbiddenPathError);

    const entries = log.read();
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry.kind).toBe("blocked_read");
    expect(Object.keys(entry).sort()).toEqual(["kind", "path", "reason", "ts"]);
    expect((entry as { path: string }).path).toBe(blocked);
    expect(typeof (entry as { reason?: string }).reason).toBe("string");
    expect(JSON.stringify(entry)).not.toContain("should-not-happen");
  });
});

describe("logModelCall", () => {
  const awsKey = "AKIAIOSFODNN7EXAMPLE";
  const email = "jane.doe@example.com";

  it("stores a redacted payload with byte count and sha256 of the redacted text", () => {
    const log = createAuditLog({ path: file, now: () => new Date("2026-11-03T01:02:03.000Z") });
    log.logModelCall({
      model: "claude-haiku-5-5",
      purpose: "extract",
      payload: `deploy with key ${awsKey} and contact ${email} please`,
    });

    const raw = fs.readFileSync(file, "utf8");
    expect(raw).not.toContain(awsKey);
    expect(raw).not.toContain(email);

    const entry = log.read()[0] as Extract<ReturnType<typeof log.read>[number], { kind: "model_call" }>;
    expect(entry.kind).toBe("model_call");
    expect(entry.ts).toBe("2026-11-03T01:02:03.000Z");
    expect(entry.model).toBe("claude-haiku-5-5");
    expect(entry.purpose).toBe("extract");
    expect(entry.payload).not.toContain(awsKey);
    expect(entry.payload).not.toContain(email);
    expect(entry.bytes).toBe(Buffer.byteLength(entry.payload, "utf8"));
    expect(entry.sha256).toBe(createHash("sha256").update(entry.payload, "utf8").digest("hex"));
  });

  it("hashes the stored (redacted) payload, not the raw one", () => {
    const log = createAuditLog({ path: file });
    const raw = `contact ${email}`;
    log.logModelCall({ model: "m", purpose: "p", payload: raw });
    const entry = log.read()[0] as { payload: string; sha256: string };
    expect(entry.sha256).not.toBe(createHash("sha256").update(raw, "utf8").digest("hex"));
    expect(entry.sha256).toBe(createHash("sha256").update(entry.payload, "utf8").digest("hex"));
  });
});

describe("append-only behaviour", () => {
  it("two log instances on the same file keep every prior entry", () => {
    const a = createAuditLog({ path: file, now: () => new Date("2026-01-01T00:00:00.000Z") });
    a.logFileRead(path.join(tmp, "one.txt"), "first");

    const b = createAuditLog({ path: file, now: () => new Date("2026-01-02T00:00:00.000Z") });
    b.logFileRead(path.join(tmp, "two.txt"), "second");

    const seen = a.read();
    expect(seen.map((e) => (e as { purpose?: string }).purpose)).toEqual(["first", "second"]);
    expect(b.read()).toEqual(seen);
    expect(rawLines()).toHaveLength(2);
  });

  it.skipIf(process.platform === "win32")("creates the file with mode 0o600", () => {
    const log = createAuditLog({ path: file });
    log.logFileRead(path.join(tmp, "x.txt"), "p");
    const mode = fs.statSync(file).mode & 0o777;
    expect(mode).toBe(0o600);
  });
});

describe("read()", () => {
  it("skips a corrupt line and returns the valid entries", () => {
    const log = createAuditLog({ path: file, now: () => new Date("2026-03-03T00:00:00.000Z") });
    log.logFileRead(path.join(tmp, "a.txt"), "before");
    fs.appendFileSync(file, "this is not json {\n");
    log.logFileRead(path.join(tmp, "b.txt"), "after");

    const entries = log.read();
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => (e as { purpose?: string }).purpose)).toEqual(["before", "after"]);
    expect(log.lastError).toBeUndefined();
  });

  it("returns [] for a missing file without setting lastError", () => {
    const log = createAuditLog({ path: path.join(tmp, "does-not-exist", "audit.log") });
    expect(log.read()).toEqual([]);
    expect(log.lastError).toBeUndefined();
  });
});

describe("I/O errors", () => {
  it("does not throw on write failure and sets lastError", () => {
    const afile = path.join(tmp, "afile");
    fs.writeFileSync(afile, "I am a regular file");
    const log = createAuditLog({ path: path.join(afile, "audit.log") });

    expect(() => log.logFileRead(path.join(tmp, "x.txt"), "p")).not.toThrow();
    expect(log.lastError).toBeInstanceOf(Error);
  });

  it("does not throw on model-call write failure and sets lastError", () => {
    const afile = path.join(tmp, "afile");
    fs.writeFileSync(afile, "regular");
    const log = createAuditLog({ path: path.join(afile, "audit.log") });

    expect(() => log.logModelCall({ model: "m", purpose: "p", payload: "hi" })).not.toThrow();
    expect(log.lastError).toBeInstanceOf(Error);
  });

  it("read() on an unreadable path returns [] and sets lastError", () => {
    const afile = path.join(tmp, "afile");
    fs.writeFileSync(afile, "regular");
    const log = createAuditLog({ path: path.join(afile, "audit.log") });

    expect(log.read()).toEqual([]);
    expect(log.lastError).toBeInstanceOf(Error);
  });
});

describe("no deletion surface", () => {
  it("module exports no delete, clear, truncate, or reset function", () => {
    const names = Object.keys(auditModule);
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((n) => /delete|clear|truncate|reset|remove|purge|wipe|forget/i.test(n))).toEqual([]);
  });

  it("log object exposes no delete, clear, truncate, or reset method", () => {
    const log = createAuditLog({ path: file });
    const names = Object.keys(log);
    expect(names.sort()).toEqual(["lastError", "logFileRead", "logModelCall", "read"]);
    expect(names.filter((n) => /delete|clear|truncate|reset|remove|purge|wipe|forget/i.test(n))).toEqual([]);
  });
});
