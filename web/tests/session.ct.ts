// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSessionToken, isValidUserKey, verifySessionToken } from "@/lib/session";

describe("session", () => {
  const prev = process.env.NOD_USER_KEY;
  beforeEach(() => { process.env.NOD_USER_KEY = "founder-key-123"; });
  afterEach(() => { if (prev === undefined) delete process.env.NOD_USER_KEY; else process.env.NOD_USER_KEY = prev; });

  it("accepts only the configured key", async () => {
    expect(await isValidUserKey("founder-key-123")).toBe(true);
    expect(await isValidUserKey("founder-key-124")).toBe(false);
    expect(await isValidUserKey("")).toBe(false);
  });

  it("fails closed when no key is configured", async () => {
    delete process.env.NOD_USER_KEY;
    expect(await isValidUserKey("anything")).toBe(false);
    expect(await verifySessionToken("1.abc")).toBe(false);
  });

  it("round-trips a token and never embeds the key", async () => {
    const t = await createSessionToken();
    expect(t).not.toContain("founder-key-123");
    expect(await verifySessionToken(t)).toBe(true);
  });

  it("rejects expired, tampered and malformed tokens", async () => {
    const t = await createSessionToken(Date.now() - 8 * 24 * 3600 * 1000);
    expect(await verifySessionToken(t)).toBe(false);
    const good = await createSessionToken();
    const [exp, sig] = good.split(".");
    expect(await verifySessionToken(`${Number(exp) + 1}.${sig}`)).toBe(false);
    expect(await verifySessionToken("garbage")).toBe(false);
    expect(await verifySessionToken(undefined)).toBe(false);
  });
});
