/**
 * Client config: <.personify dir>/config (mode 0600; default ~/.personify, or $PERSONIFY_HOME) with PERSONIFY_* keys, env vars override.
 *
 *   PERSONIFY_API_URL=https://api.example
 *   PERSONIFY_API_KEY=pk_...
 *   PERSONIFY_USER=usr_...      (optional, default usr_founder)
 *   PERSONIFY_USER_KEY=usk_...  (optional; user-scoped key for `personify stats`, which reads /v1/profile/{user}/export)
 *   PERSONIFY_AGENT=agt_...     (optional, default agt_claude_code)
 *
 * A config file readable by group/other is refused (the key would be exposed): returns null, fails open.
 * Never logs or returns the file contents except the parsed values.
 */
import { statSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface PersonifyConfig {
  apiUrl: string;
  apiKey: string;
  user: string;
  agent: string;
  /** User key for user-scoped endpoints (export, grants). Falls back to apiKey when unset. */
  userKey: string;
}

export const DEFAULT_USER = "usr_founder";
export const DEFAULT_AGENT = "agt_claude_code";

/** `dir` is the .personify directory; PERSONIFY_HOME overrides ~/.personify (same rule as the daemon). */
export function configPath(dir: string = process.env.PERSONIFY_HOME || join(homedir(), ".personify")): string {
  return join(dir, "config");
}

export function parseConfig(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = (m[2] ?? "").trim();
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) v = v.slice(1, -1);
    out[m[1]!] = v;
  }
  return out;
}

export interface LoadConfigOptions {
  /** The .personify directory. */
  dir?: string;
  env?: NodeJS.ProcessEnv;
}

/** Null when unconfigured, unreadable, or the file permissions are too open. Never throws. */
export function loadConfig(opts: LoadConfigOptions = {}): PersonifyConfig | null {
  try {
    const env = opts.env ?? process.env;
    const path = configPath(opts.dir);
    let file: Record<string, string> = {};
    try {
      const st = statSync(path);
      if (process.platform !== "win32" && (st.mode & 0o077) !== 0) return null;
      file = parseConfig(readFileSync(path, "utf8"));
    } catch {
      file = {};
    }
    const pick = (k: string): string | undefined => env[k] || file[k] || undefined;
    const apiUrl = pick("PERSONIFY_API_URL");
    const apiKey = pick("PERSONIFY_API_KEY");
    if (!apiUrl || !apiKey) return null;
    return { apiUrl, apiKey, user: pick("PERSONIFY_USER") ?? DEFAULT_USER, agent: pick("PERSONIFY_AGENT") ?? DEFAULT_AGENT, userKey: pick("PERSONIFY_USER_KEY") ?? apiKey };
  } catch {
    return null;
  }
}
