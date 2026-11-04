import { describe, expect, it } from "vitest";
import { scriptedPrompter } from "../../src/cli/io.js";
import { redLinesStep } from "../../src/cli/redlines.js";

describe("red lines step", () => {
  it("shows credential access pre-checked and locked", async () => {
    const io = scriptedPrompter([""]);
    await redLinesStep(io);
    expect(io.out.join("\n")).toMatch(/\[x\]\s+1\. Credential access/);
  });

  it("Enter adds nothing beyond the built-in credential line", async () => {
    expect(await redLinesStep(scriptedPrompter([""]))).toEqual([]);
  });

  it("maps checked actions to RedLine values", async () => {
    expect(await redLinesStep(scriptedPrompter(["2 3 4"]))).toEqual([
      { kind: "action", action: "delete_files" },
      { kind: "action", action: "force_push" },
      { kind: "action", action: "db_migration" },
    ]);
  });

  it("selecting 1 (credentials) cannot remove or duplicate it", async () => {
    expect(await redLinesStep(scriptedPrompter(["1"]))).toEqual([]);
  });

  it("collects custom path globs, deduped, skipping junk", async () => {
    const out = await redLinesStep(scriptedPrompter(["5", "infra/**", "infra/**", "bad\u0001glob", "**/migrations/**", ""]));
    expect(out).toEqual([
      { kind: "path", glob: "infra/**" },
      { kind: "path", glob: "**/migrations/**" },
    ]);
  });

  it("'all' includes custom paths and every action", async () => {
    const out = await redLinesStep(scriptedPrompter(["all", "secrets/**", ""]));
    expect(out).toHaveLength(4);
    expect(out[3]).toEqual({ kind: "path", glob: "secrets/**" });
  });

  it("re-asks on bad input", async () => {
    const io = scriptedPrompter(["zzz", "2"]);
    expect(await redLinesStep(io)).toEqual([{ kind: "action", action: "delete_files" }]);
  });
});
