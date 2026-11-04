/**
 * Done-check on stop: if the session's task has active done_ness rules, block the stop once with
 * a short verification checklist built from the goal + those rules. Respects stop_hook_active, so
 * the follow-up stop is never blocked again.
 *
 * Returns a `deny` HookAction (a block with a reason). NOTE for Track B: formatClaudeCode's Stop
 * case currently only turns `answer` into {"decision":"block"}; it must also map `deny`.
 */
import type { AgentEvent, HookAction, Rule } from "../shared/schema.js";
import type { Store } from "../daemon/store.js";
import { redactSummary } from "../ingest/decisions.js";
import { selectInjectableRules } from "./doneCheck.js";
import { scopeContext } from "./repoScope.js";
import { splitGoal, taskIdFor } from "./taskGoal.js";

const MAX_CHECKS = 4;
const MAX_REASON = 700;

export function doneNessRules(store: Store, repo?: string, root?: string): Rule[] {
  const all = store.listRules({ activeOnly: true });
  const scope = scopeContext(store, all, { ...(repo ? { repo } : {}), ...(root ? { root } : {}) });
  return selectInjectableRules(all, repo, Number.MAX_SAFE_INTEGER, scope)
    .filter((r) => r.decisionType === "done_ness")
    .slice(0, MAX_CHECKS);
}

export function buildChecklist(goal: string, rules: Rule[]): string {
  const g = redactSummary(splitGoal(goal).goal, 160);
  const items = rules.map((r, i) => `${i + 1}. ${redactSummary(r.text, 140)}`);
  const text = [
    "Before you stop, verify against the task goal and confirm each item (this check runs once):",
    `Goal: ${g}`,
    ...items,
    "If anything is unverified, do it now. Then state what you verified and finish.",
  ].join("\n");
  return text.length > MAX_REASON ? text.slice(0, MAX_REASON - 1).trimEnd() + "…" : text;
}

export function doneCheck(store: Store, event: AgentEvent, stopHookActive: boolean): HookAction {
  if (stopHookActive) return { action: "allow" };
  const task = store.getTask(taskIdFor(event.sessionId));
  if (!task) return { action: "allow" };
  const rules = doneNessRules(store, event.repo);
  if (rules.length === 0) return { action: "allow" };
  return { action: "deny", reason: buildChecklist(task.goal, rules) };
}
