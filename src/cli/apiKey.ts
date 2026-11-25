/**
 * `personify key` and the API key step of `personify init`.
 *
 * The key is asked for at a prompt, never taken as a command-line argument (that would land in
 * shell history). It is stored by sdk/anthropicKey.ts in <.personify dir>/config with mode 0600.
 */
import {
  checkAnthropicKey,
  configTooOpen,
  looksLikeAnthropicKey,
  maskKey,
  removeAnthropicKey,
  resolveAnthropicKey,
  saveAnthropicKey,
  type KeyCheck,
} from "../sdk/anthropicKey.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";

export type KeyChecker = (key: string) => Promise<KeyCheck>;

const WITHOUT_KEY =
  "Without a key, hooks and shadow logging still work, but no rules are learned from your history.";

export function keyStatusLines(env: CliEnv, procEnv: NodeJS.ProcessEnv = process.env): string[] {
  const r = resolveAnthropicKey({ dir: env.personifyDir, env: procEnv });
  const lines = ["personify key", ""];
  if (r) {
    lines.push(`  Anthropic API key: set (${maskKey(r.key)}, from ${r.source === "env" ? "the ANTHROPIC_API_KEY environment variable" : "~/.personify/config"})`);
  } else {
    lines.push("  Anthropic API key: not set.", `  ${WITHOUT_KEY}`, "  Run `personify key set` to add one.");
  }
  if (configTooOpen({ dir: env.personifyDir })) {
    lines.push("  Warning: ~/.personify/config is readable by other users, so it is ignored. Run `chmod 600` on it or `personify key set`.");
  }
  return lines;
}

/** Ask for a key, check it, save it. Returns true when a key was saved. */
export async function promptForKey(io: Prompter, env: CliEnv, check: KeyChecker = checkAnthropicKey, skipLabel = "skip"): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const raw = (await io.ask(`Paste your Anthropic API key (sk-ant-…), or press Enter to ${skipLabel}: `)).trim();
    if (!raw) return false;
    if (!looksLikeAnthropicKey(raw)) {
      io.print("  That doesn't look like an Anthropic API key. Keys start with sk-ant-.");
      continue;
    }
    const result = await check(raw);
    if (result === "invalid") {
      io.print("  Anthropic rejected that key. Check it at console.anthropic.com and try again.");
      continue;
    }
    saveAnthropicKey(raw, { dir: env.personifyDir });
    io.print(
      result === "ok"
        ? `  Key saved (${maskKey(raw)}) to ~/.personify/config, readable only by you.`
        : `  Couldn't reach Anthropic to check the key, so it was saved unchecked (${maskKey(raw)}).`,
    );
    return true;
  }
  io.print("  No key saved.");
  return false;
}

/** The init step. Never blocks init: skipping is fine. */
export async function apiKeyStep(io: Prompter, env: CliEnv, check?: KeyChecker, procEnv: NodeJS.ProcessEnv = process.env): Promise<void> {
  const r = resolveAnthropicKey({ dir: env.personifyDir, env: procEnv });
  if (r) {
    io.print(`  Anthropic API key: found (${maskKey(r.key)}).`);
    return;
  }
  io.print("  Personify uses YOUR OWN Anthropic API key to learn rules. It is stored only on this");
  io.print("  machine and only ever sent to Anthropic.");
  io.print(`  ${WITHOUT_KEY}`);
  const saved = await promptForKey(io, env, check);
  if (!saved) io.print("  Skipped. Add one later with `personify key set`.");
}

export async function keyCommand(args: string[], env: CliEnv, io: () => Prompter, check?: KeyChecker): Promise<{ lines: string[]; code: number }> {
  const sub = args[0] ?? "status";
  if (sub === "status") return { lines: keyStatusLines(env), code: 0 };
  if (sub === "remove") {
    removeAnthropicKey({ dir: env.personifyDir });
    const still = resolveAnthropicKey({ dir: env.personifyDir });
    return {
      lines: ["Removed the key from ~/.personify/config.", ...(still?.source === "env" ? ["ANTHROPIC_API_KEY is still set in your environment."] : [])],
      code: 0,
    };
  }
  if (sub === "set") {
    if (args.length > 1) return { lines: ["Don't pass the key as an argument (it would be saved in your shell history). Run `personify key set` and paste it at the prompt."], code: 1 };
    const p = io();
    try {
      const saved = await promptForKey(p, env, check, "cancel");
      return { lines: [], code: saved ? 0 : 1 };
    } finally {
      p.close();
    }
  }
  return { lines: ["usage: personify key [status|set|remove]"], code: 1 };
}
