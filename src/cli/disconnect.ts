/** `personify disconnect`: remove personify hooks from agent configs and stop the daemon. Keeps your data. */
import { tildify } from "../ingest/privacy/paths.js";
import { uninstallFor } from "./connect.js";
import { realDaemon, type DaemonControl } from "./daemonControl.js";
import type { CliEnv } from "./env.js";
import { AGENT_LABEL } from "./hooksState.js";
import type { AgentName } from "../shared/schema.js";

export interface DisconnectReport {
  lines: string[];
  failures: number;
}

export async function disconnect(env: CliEnv, daemon: DaemonControl = realDaemon): Promise<DisconnectReport> {
  const lines: string[] = [];
  let failures = 0;
  for (const agent of ["claude_code", "cursor", "codex"] as AgentName[]) {
    const r = uninstallFor(env, agent);
    if (!r.ok) {
      failures++;
      lines.push(`  ${AGENT_LABEL[agent]}: could not remove hooks, config left untouched (${r.error})`);
    } else if (r.changed) {
      lines.push(`  ${AGENT_LABEL[agent]}: hooks removed${r.backupPath ? ` (backup: ${tildify(r.backupPath, env.home)})` : ""}`);
    } else {
      lines.push(`  ${AGENT_LABEL[agent]}: nothing to remove`);
    }
  }
  const d = await daemon.stop(env);
  lines.push(d.stopped ? "  Daemon stopped." : "  Daemon was not running (or not started by personify).");
  lines.push("", `  Your learned rules and decisions are still in ${tildify(env.personifyDir, env.home)}.`, "  `personify forget --all` deletes them.");
  return { lines, failures };
}
