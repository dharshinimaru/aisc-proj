/**
 * Single-user session. The cookie is `<expiresAtMs>.<hmac>`; the HMAC key is the user key itself,
 * which only the server knows. Uses Web Crypto so it works in both the proxy and Node runtimes.
 * The user key is never put in the cookie.
 */

export const SESSION_COOKIE = "nod_session";
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;

const enc = new TextEncoder();

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sign(key: string, payload: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", k, enc.encode(`nod-session:${payload}`)));
}

/** Constant-time string compare. */
export function safeEqual(a: string, b: string): boolean {
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < Math.max(ab.length, bb.length); i++) diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

export function configuredKey(): string | null {
  const k = process.env.NOD_USER_KEY;
  return k && k.length > 0 ? k : null;
}

export async function isValidUserKey(candidate: string): Promise<boolean> {
  const key = configuredKey();
  if (!key) return false; // fail closed: no key configured → nobody gets in
  // Hash both sides so length never leaks and the compare is fixed-size.
  const [a, b] = await Promise.all([sign(key, candidate), sign(key, key)]);
  return safeEqual(a, b);
}

export async function createSessionToken(now = Date.now()): Promise<string> {
  const key = configuredKey();
  if (!key) throw new Error("NOD_USER_KEY is not set");
  const exp = String(now + SESSION_TTL_SECONDS * 1000);
  return `${exp}.${await sign(key, exp)}`;
}

export async function verifySessionToken(token: string | undefined, now = Date.now()): Promise<boolean> {
  const key = configuredKey();
  if (!key || !token) return false;
  const dot = token.indexOf(".");
  if (dot < 1) return false;
  const exp = token.slice(0, dot);
  if (!/^\d+$/.test(exp) || Number(exp) <= now) return false;
  return safeEqual(token.slice(dot + 1), await sign(key, exp));
}
