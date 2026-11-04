/**
 * Step 6: connect. Calls the existing installers (src/daemon/install/*) on the REAL config
 * files, but only after an explicit y/N per agent (default No). Installers back up before
 * modifying and refuse malformed files. Then starts the daemon.
 */
import { delimiter, join } from "node:path";
import { accessSync, constants } from "node:fs";
import { install as installCodex, uninstall as uninstallCodex } from "../daemon/install/codex.js";
import { install as installCursor, uninstall as uninstallCursor } from "../daemon/install/cursor.js";
import { installClaudeCodeHooks, uninstallClaudeCodeHooks } from "../daemon/install/claudeCode.js";
import { tildify } from "../ingest/privacy/paths.js";
import type { AgentName } from "../shared/schema.js";
import type { DaemonControl } from "./daemonControl.js";
import { hooksInstalled } from "./hooksState.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";

export interface AgentTarget {
  agent: AgentName;
  label: string;
  /** Config file (or directory, for Codex) that will be modified. */
  path: string;
}

export function agentTargets(env: CliEnv, present: Record<AgentName, boolean>): AgentTarget[] {
  const all: AgentTarget[] = [
    { agent: "claude_code", label: "Claude Code", path: env.claudeSettingsPath },
    { agent: "cursor", label: "Cursor", path: env.cursorHooksPath },
    { agent: "codex", label: "Codex", path: env.codexDir },
  ];
  return all.filter((t) => present[t.agent]);
}

export interface InstallOutcome {
  agent: AgentName;
  ok: boolean;
  changed?: boolean;
  backupPath?: string;
  error?: string;
}

export function installFor(env: CliEnv, agent: AgentName): InstallOutcome {
  try {
    if (agent === "claude_code") {
      const r = installClaudeCodeHooks(env.claudeSettingsPath);
      return { agent, ok: true, changed: r.changed, ...(r.backupPath ? { backupPath: r.backupPath } : {}) };
    }
    if (agent === "cursor") {
      const r = installCursor(env.cursorHooksPath);
      return { agent, ok: true, changed: r.changed, ...(r.backupPath ? { backupPath: r.backupPath } : {}) };
    }
    installCodex(env.codexDir);
    return { agent, ok: true, changed: true, backupPath: join(env.codexDir, "config.toml.personify.bak") };
  } catch (e) {
    return { agent, ok: false, error: (e as Error).message };
  }
}

export function uninstallFor(env: CliEnv, agent: AgentName): InstallOutcome {
  try {
    if (agent === "claude_code") return { agent, ok: true, changed: uninstallClaudeCodeHooks(env.claudeSettingsPath).changed };
    if (agent === "cursor") {
      const r = uninstallCursor(env.cursorHooksPath);
      return { agent, ok: true, changed: r.changed, ...(r.backupPath ? { backupPath: r.backupPath } : {}) };
    }
    const had = hooksInstalled(env).codex; // the Codex uninstaller doesn't report whether it changed anything
    uninstallCodex(env.codexDir);
    return { agent, ok: true, changed: had };
  } catch (e) {
    return { agent, ok: false, error: (e as Error).message };
  }
}

export function onPath(bin: string, pathVar: string = process.env.PATH ?? ""): boolean {
  return pathVar.split(delimiter).some((dir) => {
    if (!dir) return false;
    try {
      accessSync(join(dir, bin), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

export interface ConnectResult {
  connected: AgentName[];
  declined: AgentName[];
  failed: InstallOutcome[];
  daemon?: "started" | "already_running" | "failed" | "skipped";
}

export async function connectStep(
  io: Prompter,
  env: CliEnv,
  present: Record<AgentName, boolean>,
  daemon: DaemonControl,
  pathVar?: string,
): Promise<ConnectResult> {
  const result: ConnectResult = { connected: [], declined: [], failed: [] };
  const targets = agentTargets(env, present);
  io.print("Step 6/7  Connect");
  if (targets.length === 0) {
    io.print("  No supported agent found (looked for ~/.claude, ~/.cursor, ~/.codex). Nothing to connect.");
    result.daemon = "skipped";
    return result;
  }
  io.print("  Personify adds hook entries to your agent config. Your other settings are kept, and the");
  io.print("  original file is backed up first. Nothing is modified unless you say yes.");
  for (const t of targets) {
    io.print();
    io.print(`  ${t.label}: will modify ${tildify(t.path, env.home)}`);
    if (!(await io.confirm(`  Install personify hooks for ${t.label}?`))) {
      result.declined.push(t.agent);
      io.print("  Skipped.");
      continue;
    }
    const r = installFor(env, t.agent);
    if (!r.ok) {
      result.failed.push(r);
      io.print(`  Could not install (file left untouched): ${r.error}`);
    } else {
      result.connected.push(t.agent);
      io.print(r.changed ? "  Installed." : "  Already installed.");
      if (r.backupPath) io.print(`  Backup: ${tildify(r.backupPath, env.home)}`);
    }
  }

  io.print();
  if (result.connected.length === 0) {
    io.print("  No agent connected, so the daemon was not started.");
    result.daemon = "skipped";
    return result;
  }
  if (!onPath("personify-hook", pathVar)) {
    io.print("  Note: `personify-hook` is not on your PATH yet. The hooks fail open (your agent keeps");
    io.print("  working) but will do nothing until it is. From this repo: `npm run build && npm link`.");
  }
  const d = await daemon.start(env);
  if (d.alreadyRunning) {
    result.daemon = "already_running";
    io.print(`  Daemon already running on 127.0.0.1:${env.port}.`);
  } else if (d.started) {
    result.daemon = "started";
    io.print(`  Daemon started on 127.0.0.1:${env.port}.`);
  } else {
    result.daemon = "failed";
    io.print(`  Could not start the daemon: ${d.error ?? "unknown error"}. Hooks fail open until it runs.`);
  }
  return result;
}

