import { createHash } from "node:crypto";

/**
 * Redacted digest of caller state for the outcome store. Raw state is never persisted:
 * strings become length + short hash, numbers/booleans are kept, containers become a shape marker.
 */
export function stateDigest(state: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(state)) {
    if (typeof v === "string") out[k] = { len: v.length, h: createHash("sha256").update(v).digest("hex").slice(0, 12) };
    else if (typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
    else if (Array.isArray(v)) out[k] = { array: v.length };
    else out[k] = { object: Object.keys(v as object).length };
  }
  return out;
}
