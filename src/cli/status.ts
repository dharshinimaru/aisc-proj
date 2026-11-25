/**
 * `personify status`: what it has learned and what it's doing. Read-only; never creates the DB.
 * No accuracy claims: prediction is unproven, so live agreement (if any exists) is shown with its
 * sample size and labelled early.
 */
import { existsSync } from "node:fs";
import { openStore } from "../daemon/store.js";
import { tildify } from "../ingest/privacy/paths.js";
import { describeRedLine, withCredentialLine } from "./redlines.js";
import { DECISION_TYPES, USER_ID } from "./init.js";
import type { CliEnv } from "./env.js";
import { realDaemon, type DaemonControl } from "./daemonControl.js";
import { AGENT_LABEL, hooksInstalled } from "./hooksState.js";
import { resolveAnthropicKey } from "../sdk/anthropicKey.js";
import { allStatuses, readRecords, readyLine } from "../daemon/autoAnswer.js";

export async function statusLines(env: CliEnv, daemon: DaemonControl = realDaemon): Promise<string[]> {
  const hooks = hooksInstalled(env);
  const up = await daemon.isUp(env);
  const lines = ["personify status", ""];
  lines.push("  Connected");
  for (const [agent, on] of Object.entries(hooks)) lines.push(`    ${AGENT_LABEL[agent as keyof typeof hooks].padEnd(12)} ${on ? "hooks installed" : "not connected"}`);
  lines.push(`    Daemon       ${up ? `running on 127.0.0.1:${env.port}` : "not running (hooks fail open)"}`);
  const key = resolveAnthropicKey({ dir: env.personifyDir });
  lines.push(`    API key      ${key ? `set (${key.source === "env" ? "environment" : "~/.personify/config"})` : "not set: no rules are learned (`personify key set`)"}`);

  if (!existsSync(env.dbPath)) {
    lines.push("", "  Nothing learned yet. Run `personify init`.");
    return lines;
  }
  const store = openStore(env.dbPath);
  try {
    const settings = store.getSettings(USER_ID);
    const rules = store.listRules({ activeOnly: true });
    const decisions = store.listDecisions();
    const autonomy = new Map(store.listAutonomy().map((a) => [a.decisionType, a]));

    lines.push("", "  Learned");
    const by = (s: string): number => rules.filter((r) => r.strength === s).length;
    lines.push(`    ${rules.length} rule${rules.length === 1 ? "" : "s"}: ${by("strong")} strong, ${by("repo_specific")} repo-specific, ${by("weak")} weak`);
    lines.push(`    ${decisions.length} decision record${decisions.length === 1 ? "" : "s"} from ${settings?.includedRepos.length ?? 0} included repo(s)`);

    lines.push("", "  Mode per decision type");
    for (const type of DECISION_TYPES) {
      const a = autonomy.get(type);
      const n = decisions.filter((d) => d.type === type).length;
      const mode = (a?.mode ?? "shadow").toUpperCase().replace("_", " ");
      let extra = "";
      if (a && a.sampleSize > 0 && a.liveAccuracy !== undefined) {
        extra = `  live agreement ${Math.round(a.liveAccuracy * 100)}% over ${a.sampleSize} check${a.sampleSize === 1 ? "" : "s"} (early, not validated)`;
      }
      lines.push(`    ${type.padEnd(15)} ${mode.padEnd(15)} ${String(n).padStart(4)} decisions${extra}`);
    }

    const ready = allStatuses(readRecords(env.personifyDir)).filter((s) => s.ready && autonomy.get(s.type)?.mode !== "auto");
    if (ready.length) {
      lines.push("", "  Ready to answer for you (nothing changes until you turn it on)");
      for (const s of ready) lines.push(`    ${readyLine(s)}`);
    }

    lines.push("", "  Red lines");
    lines.push("    " + withCredentialLine(settings?.redLines ?? []).map(describeRedLine).join(", "));
    lines.push("", `  Data: ${tildify(env.personifyDir, env.home)} (local only). Audit log: ${tildify(env.auditPath, env.home)}`);
  } finally {
    store.close();
  }
  return lines;
}
