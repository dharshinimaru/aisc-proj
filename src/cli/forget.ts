/**
 * `personify forget`: delete one rule, or `--all` to wipe ~/.personify and uninstall hooks.
 *
 * --all asks first (default No) unless --yes. It stops the daemon, removes hooks from every agent
 * config, then deletes the personify directory. Backups the installers made next to your agent
 * configs are copies of YOUR files, so they're listed and only deleted if you say yes
 * (default No; --yes never deletes them).
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import Database from "better-sqlite3";
import { openStore } from "../daemon/store.js";
import { tildify } from "../ingest/privacy/paths.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";
import { disconnect } from "./disconnect.js";
import { realDaemon, type DaemonControl } from "./daemonControl.js";

export function listBackups(env: CliEnv): string[] {
  const out: string[] = [];
  for (const dir of [dirname(env.claudeSettingsPath), dirname(env.cursorHooksPath), env.codexDir]) {
    try {
      for (const f of readdirSync(dir)) if (f.includes("personify-backup-") || f.endsWith(".personify.bak")) out.push(join(dir, f));
    } catch {
      /* dir missing */
    }
  }
  return out.sort();
}

export interface ForgetAllResult {
  lines: string[];
  wiped: boolean;
}

export async function forgetAll(env: CliEnv, io: Prompter, opts: { yes?: boolean; daemon?: DaemonControl } = {}): Promise<ForgetAllResult> {
  if (basename(env.personifyDir) !== ".personify" || env.personifyDir === env.home) {
    return { lines: ["  Refusing to wipe: the data directory is not a .personify folder."], wiped: false };
  }
  io.print("This will:");
  io.print("  - stop the personify daemon");
  io.print("  - remove personify hooks from Claude Code, Cursor and Codex (other settings are kept)");
  io.print(`  - DELETE ${tildify(env.personifyDir, env.home)}: every rule, decision, setting and the audit log`);
  if (!opts.yes && !(await io.confirm("Wipe everything?"))) return { lines: ["  Cancelled. Nothing was changed."], wiped: false };

  const lines: string[] = [];
  const dc = await disconnect(env, opts.daemon ?? realDaemon);
  lines.push(...dc.lines.filter((l) => !l.includes("still in") && !l.includes("forget --all")));
  if (dc.failures > 0) {
    // Hooks that couldn't be removed would point at a daemon whose data we're about to delete. Stop here.
    lines.push("", "  Not wiping data because some hooks could not be removed. Fix the config above and retry.");
    return { lines, wiped: false };
  }
  if (existsSync(env.personifyDir)) rmSync(env.personifyDir, { recursive: true, force: true });
  lines.push(`  Deleted ${tildify(env.personifyDir, env.home)}.`);
  const backups = listBackups(env);
  if (backups.length > 0) {
    io.print(lines.join("\n"));
    lines.length = 0;
    io.print();
    io.print("  Config backups made by the installers (copies of your own files):");
    for (const b of backups) io.print(`    ${tildify(b, env.home)}`);
    if (!opts.yes && (await io.confirm("Delete these backups too?"))) {
      for (const b of backups) rmSync(b, { force: true });
      lines.push(`  Deleted ${backups.length} backup${backups.length === 1 ? "" : "s"}.`);
    } else {
      lines.push("  Backups left in place.");
    }
  }
  return { lines, wiped: true };
}

/** Delete a single rule by id or unique id prefix. */
export function forgetRule(env: CliEnv, idOrPrefix: string): { lines: string[]; ok: boolean } {
  if (!existsSync(env.dbPath)) return { lines: ["  Nothing learned yet."], ok: false };
  const store = openStore(env.dbPath);
  const rules = store.listRules();
  store.close();
  if (!idOrPrefix) {
    const lines = ["  Usage: personify forget <rule-id>   (or --all)", ""];
    for (const r of rules) lines.push(`  ${r.id.slice(0, 8)}  ${r.text}`);
    return { lines, ok: false };
  }
  const matches = rules.filter((r) => r.id === idOrPrefix || (idOrPrefix.length >= 4 && r.id.startsWith(idOrPrefix)));
  if (matches.length !== 1) {
    return { lines: [matches.length === 0 ? `  No rule matches "${idOrPrefix}".` : `  "${idOrPrefix}" matches ${matches.length} rules; use more characters.`], ok: false };
  }
  // The Store interface has no delete; remove the row directly (schema: rules.id).
  const db = new Database(env.dbPath);
  try {
    db.prepare("DELETE FROM rules WHERE id = ?").run(matches[0]!.id);
  } finally {
    db.close();
  }
  return { lines: [`  Deleted rule: ${matches[0]!.text}`], ok: true };
}
