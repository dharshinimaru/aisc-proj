import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, parseConfig } from "../../src/sdk/config.js";

function home(content: string, mode = 0o600): string {
  const h = mkdtempSync(join(tmpdir(), "pf-cfg-"));
  mkdirSync(join(h, ".personify"));
  const f = join(h, ".personify", "config");
  writeFileSync(f, content);
  chmodSync(f, mode);
  return h;
}

describe("sdk config", () => {
  it("parses KEY=value, quotes, comments and export", () => {
    expect(parseConfig('# c\nPERSONIFY_API_URL="https://a"\nexport PERSONIFY_API_KEY=k\n\nbad line')).toEqual({
      PERSONIFY_API_URL: "https://a",
      PERSONIFY_API_KEY: "k",
    });
  });

  it("loads a 0600 file with defaults for user and agent", () => {
    const h = home("PERSONIFY_API_URL=https://a\nPERSONIFY_API_KEY=k\n");
    expect(loadConfig({ home: h, env: {} })).toEqual({ apiUrl: "https://a", apiKey: "k", user: "usr_founder", agent: "agt_claude_code" });
  });

  it("env overrides the file", () => {
    const h = home("PERSONIFY_API_URL=https://a\nPERSONIFY_API_KEY=k\n");
    expect(loadConfig({ home: h, env: { PERSONIFY_API_KEY: "k2" } })?.apiKey).toBe("k2");
  });

  it("refuses a group/world-readable file", () => {
    const h = home("PERSONIFY_API_URL=https://a\nPERSONIFY_API_KEY=k\n", 0o644);
    expect(loadConfig({ home: h, env: {} })).toBeNull();
  });

  it("returns null when missing or incomplete", () => {
    expect(loadConfig({ home: mkdtempSync(join(tmpdir(), "pf-cfg-")), env: {} })).toBeNull();
    expect(loadConfig({ home: home("PERSONIFY_API_URL=https://a\n"), env: {} })).toBeNull();
  });
});
