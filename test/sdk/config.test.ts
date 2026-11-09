import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { configPath, loadConfig, parseConfig } from "../../src/sdk/config.js";

/** Returns the .personify directory itself (the PERSONIFY_HOME convention). */
function home(content: string, mode = 0o600): string {
  const h = mkdtempSync(join(tmpdir(), "pf-cfg-"));
  const f = join(h, "config");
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
    expect(loadConfig({ dir: h, env: {} })).toEqual({ apiUrl: "https://a", apiKey: "k", user: "usr_founder", agent: "agt_claude_code", userKey: "k" });
  });

  it("uses PERSONIFY_USER_KEY when present, else falls back to the api key", () => {
    const h = home("PERSONIFY_API_URL=https://a\nPERSONIFY_API_KEY=agk\nPERSONIFY_USER_KEY=usk\n");
    expect(loadConfig({ dir: h, env: {} })?.userKey).toBe("usk");
  });

  it("PERSONIFY_HOME is the .personify directory itself", () => {
    const prev = process.env.PERSONIFY_HOME;
    process.env.PERSONIFY_HOME = "/x/scratch";
    try {
      expect(configPath()).toBe("/x/scratch/config");
    } finally {
      if (prev === undefined) delete process.env.PERSONIFY_HOME;
      else process.env.PERSONIFY_HOME = prev;
    }
  });

  it("env overrides the file", () => {
    const h = home("PERSONIFY_API_URL=https://a\nPERSONIFY_API_KEY=k\n");
    expect(loadConfig({ dir: h, env: { PERSONIFY_API_KEY: "k2" } })?.apiKey).toBe("k2");
  });

  it("refuses a group/world-readable file", () => {
    const h = home("PERSONIFY_API_URL=https://a\nPERSONIFY_API_KEY=k\n", 0o644);
    expect(loadConfig({ dir: h, env: {} })).toBeNull();
  });

  it("returns null when missing or incomplete", () => {
    expect(loadConfig({ dir: mkdtempSync(join(tmpdir(), "pf-cfg-")), env: {} })).toBeNull();
    expect(loadConfig({ dir: home("PERSONIFY_API_URL=https://a\n"), env: {} })).toBeNull();
  });
});
