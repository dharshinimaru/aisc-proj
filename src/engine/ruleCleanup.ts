/**
 * Applies the rule-quality policy to rules ALREADY in the store (written before the policy):
 *  - endorsing-destructive and "pick the Recommended option" rules      → deactivated
 *  - rules scoped to, or learned only from, personify's own worktrees   → deactivated
 *  - rules seen fewer than 2 times that claim more than "weak"          → downgraded to weak
 * Never deletes: deactivated rules stay in the store (active=false) so this is reversible.
 * Returns counts only.
 */
import type { Rule } from "../shared/schema.js";
import type { Store } from "../daemon/store.js";
import { isOwnWorktreeRepo } from "../ingest/claudeTranscripts.js";
import { isBadRuleText } from "./rules.js";

export interface CleanupReport {
  scanned: number;
  deactivatedBadText: number;
  deactivatedOwnWorktree: number;
  downgradedToWeak: number;
}

function ownWorktreeRule(r: Rule, store: Store): boolean {
  if ((r.scope.kind === "repo" || r.scope.kind === "repo_phase") && isOwnWorktreeRepo(r.scope.repo)) return true;
  const repos: string[] = [];
  for (const id of r.sourceDecisionIds) {
    try {
      const repo = store.getDecision(id)?.context.repo;
      if (repo) repos.push(repo);
    } catch {
      /* skip */
    }
  }
  return repos.length > 0 && repos.every((x) => isOwnWorktreeRepo(x));
}

export function cleanStoredRules(store: Store): CleanupReport {
  const report: CleanupReport = { scanned: 0, deactivatedBadText: 0, deactivatedOwnWorktree: 0, downgradedToWeak: 0 };
  for (const r of store.listRules()) {
    report.scanned++;
    let next: Rule = r;
    if (r.active && isBadRuleText(r.text, r.decisionType)) {
      next = { ...next, active: false };
      report.deactivatedBadText++;
    } else if (r.active && ownWorktreeRule(r, store)) {
      next = { ...next, active: false };
      report.deactivatedOwnWorktree++;
    }
    if (next.timesSeen < 2 && next.strength !== "weak") {
      next = { ...next, strength: "weak" };
      report.downgradedToWeak++;
    }
    if (next !== r) store.upsertRule(next);
  }
  return report;
}
