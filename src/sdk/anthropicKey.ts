/**
 * The user's own Anthropic API key, for the parts of personify that call Claude (learning rules
 * from history, the coding-agent judge, lesson extraction).
 *
 * Lookup order: ANTHROPIC_API_KEY in the environment, then ANTHROPIC_API_KEY in
 * <.personify dir>/config (the same 0600 file as the PERSONIFY_* client settings). A config file
 * readable by group/other is ignored, as in sdk/config.ts. Saving writes that file with mode 0600
 * (directory 0700) and keeps every other line. The key is never logged; show it only via maskKey().
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { configPath, parseConfig } from "./config.js";

export const KEY_VAR = "ANTHROPIC_API_KEY";

export type KeySource = "env" | "config";

export interface ResolvedKey {
  key: string;
  source: KeySource;
}

interface Opts {
  /** The .personify directory (default: $PERSONIFY_HOME or ~/.personify). */
  dir?: string;
  env?: NodeJS.ProcessEnv;
}

function readConfigFile(path: string): { text: string; tooOpen: boolean } | null {
  try {
    const st = statSync(path);
    const tooOpen = process.platform !== "win32" && (st.mode & 0o077) !== 0;
    return { text: readFileSync(path, "utf8"), tooOpen };
  } catch {
    return null;
  }
}

/** The key to use, or null. Never throws. */
export function resolveAnthropicKey(opts: Opts = {}): ResolvedKey | null {
  try {
    const env = opts.env ?? process.env;
    const fromEnv = env[KEY_VAR]?.trim();
    if (fromEnv) return { key: fromEnv, source: "env" };
    const file = readConfigFile(configPath(opts.dir));
    if (!file || file.tooOpen) return null;
    const v = parseConfig(file.text)[KEY_VAR]?.trim();
    return v ? { key: v, source: "config" } : null;
  } catch {
    return null;
  }
}

/** True when the config file exists but group/other can read it (so it is ignored). */
export function configTooOpen(opts: Opts = {}): boolean {
  return readConfigFile(configPath(opts.dir))?.tooOpen ?? false;
}

/** Rejects obvious paste mistakes. Does not prove the key works; see checkAnthropicKey. */
export function looksLikeAnthropicKey(key: string): boolean {
  return /^sk-ant-[A-Za-z0-9_-]{20,}$/.test(key);
}

export function maskKey(key: string): string {
  return key.length <= 12 ? "sk-ant-…" : `${key.slice(0, 7)}…${key.slice(-4)}`;
}

function rewrite(opts: Opts, value: string | null): void {
  const path = configPath(opts.dir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const existing = readConfigFile(path)?.text ?? "";
  const kept = existing
    .split(/\r?\n/)
    .filter((l) => !/^\s*(?:export\s+)?ANTHROPIC_API_KEY\s*=/.test(l))
    .join("\n")
    .replace(/\n+$/, "");
  const lines = [kept, value !== null ? `${KEY_VAR}=${value}` : ""].filter((l) => l.length > 0);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, lines.length ? `${lines.join("\n")}\n` : "", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  chmodSync(path, 0o600); // also fixes a pre-existing file that was too open
}

export function saveAnthropicKey(key: string, opts: Opts = {}): void {
  const k = key.trim();
  if (!looksLikeAnthropicKey(k)) throw new Error("that doesn't look like an Anthropic API key (sk-ant-…)");
  rewrite(opts, k);
}

export function removeAnthropicKey(opts: Opts = {}): void {
  if (readConfigFile(configPath(opts.dir)) === null) return;
  rewrite(opts, null);
}

export type KeyCheck = "ok" | "invalid" | "unreachable";

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; signal: AbortSignal }) => Promise<{ status: number }>;

/** One free request (list models) to see whether Anthropic accepts the key. */
export async function checkAnthropicKey(key: string, fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike): Promise<KeyCheck> {
  try {
    const res = await fetchImpl("https://api.anthropic.com/v1/models?limit=1", {
      method: "GET",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 200) return "ok";
    if (res.status === 401 || res.status === 403) return "invalid";
    return "unreachable";
  } catch {
    return "unreachable";
  }
}
