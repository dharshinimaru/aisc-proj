import { describe, expect, it } from "vitest";
import { CONSENT_FLAG, consentGiven } from "../src/engine/ceilingGate.js";

describe("ceiling consent gate", () => {
  it("refuses without the flag", () => {
    expect(consentGiven([])).toBe(false);
    expect(consentGiven(["node", "ceilingCli.ts"])).toBe(false);
  });
  it("refuses near-miss flags", () => {
    expect(consentGiven(["--i-understand"])).toBe(false);
    expect(consentGiven(["--i-understand-sends-unredacted=false"])).toBe(false);
    expect(consentGiven(["i-understand-sends-unredacted"])).toBe(false);
  });
  it("accepts the exact flag anywhere in argv", () => {
    expect(CONSENT_FLAG).toBe("--i-understand-sends-unredacted");
    expect(consentGiven(["node", "x.ts", CONSENT_FLAG])).toBe(true);
    expect(consentGiven([CONSENT_FLAG, "--other"])).toBe(true);
  });
});
