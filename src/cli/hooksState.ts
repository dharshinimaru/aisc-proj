/** Read-only check of which agents currently have personify hooks installed. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isInstalled } from "../daemon/install/claudeCode.js";
import type { AgentName } from "../shared/schema.js";
import type { CliEnv } from "./env.js";

const contains = (file: string, re: RegExp): boolean => {
  try {
    return existsSync(file) && re.test(readFileSync(file, "utf8"));
  } catch {
    return false;
  }
};

export function hooksInstalled(env: CliEnv): Record<AgentName, boolean> {
  let claude = false;
  try {
    claude = isInstalled(env.claudeSettingsPath);
  } catch {
    claude = false;
  }
  return {
    claude_code: claude,
    cursor: contains(env.cursorHooksPath, /\bpersonify-hook\s+cursor\b/),
    codex: contains(join(env.codexDir, "hooks.json"), /\bpersonify-hook\s+codex\b/),
  };
}

export const AGENT_LABEL: Record<AgentName, string> = { claude_code: "Claude Code", cursor: "Cursor", codex: "Codex" };
