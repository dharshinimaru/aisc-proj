/**
 * Task goal capture. On prompt_submit the FIRST prompt of a session creates a Task whose goal is
 * a short redacted summary; later prompts append as redirections (the goal keeps the first
 * summary plus the last few redirections).
 *
 * PRIVACY: the raw prompt exists only as the argument to captureGoal. What is stored is
 * redactSummary(first sentence, 160): code blocks, emails, keys, URLs-with-creds and paths are
 * scrubbed and the text is hard-capped. Runs inside the hook's short observe timeout, so there
 * is no LLM call here.
 */
import type { AgentEvent, Task } from "../shared/schema.js";
import { redactSummary } from "../ingest/decisions.js";
import type { Store } from "../daemon/store.js";

export const GOAL_MAX = 160;
export const MAX_REDIRECTIONS = 3;
const SEP = "\n+ ";

export const taskIdFor = (sessionId: string): string => `task_${sessionId}`;

/** First goal line and the redirections appended after it. */
export function splitGoal(goal: string): { goal: string; redirections: string[] } {
  const [first = "", ...rest] = goal.split(SEP);
  return { goal: first, redirections: rest };
}

function summarizePrompt(prompt: string): string {
  const stripped = prompt.replace(/```[\s\S]*?(```|$)/g, " [code] ").trim();
  const first = stripped.split(/\n|(?<=[.!?])\s+/).find((l) => l.trim().length > 0) ?? "";
  return redactSummary(first, GOAL_MAX);
}

/** Acknowledgements like "yes" or "continue" are not redirections. */
const isTrivial = (summary: string): boolean => summary.split(/\s+/).filter(Boolean).length < 3;

export function captureGoal(store: Store, event: AgentEvent, rawPrompt: unknown): Task | undefined {
  if (typeof rawPrompt !== "string" || !rawPrompt.trim()) return undefined;
  const summary = summarizePrompt(rawPrompt);
  if (!summary) return undefined;
  const id = taskIdFor(event.sessionId);
  const existing = store.getTask(id);
  if (!existing) {
    const task: Task = {
      id,
      sessionId: event.sessionId,
      agent: event.agent,
      goal: summary,
      definitionOfDone: [],
      outOfScope: [],
      confirmedByUser: false,
      startedAt: event.timestamp,
    };
    store.upsertTask(task);
    return task;
  }
  if (isTrivial(summary)) return existing;
  const { goal, redirections } = splitGoal(existing.goal);
  if (redirections[redirections.length - 1] === summary) return existing;
  const next = [...redirections, summary].slice(-MAX_REDIRECTIONS);
  const task: Task = { ...existing, goal: [goal, ...next].join(SEP) };
  store.upsertTask(task);
  return task;
}
