/**
 * Rule extraction: clusters Decision records and asks Haiku to generalize them into Rules.
 *
 * Privacy: the LLM only ever sees redacted Decision fields (type, options, proposed, chosen,
 * signal, repo, stack). Rules point at decisions by id; they never copy them.
 */
import { createHash } from "node:crypto";
import type { Decision, DecisionType, Rule, RuleScope, RuleStrength } from "../shared/schema.js";
import { redactSummary } from "../ingest/decisions.js";
import { isOwnWorktreeRepo } from "../ingest/claudeTranscripts.js";
import { MODELS, parseJsonLoose, type LlmClient } from "./llm.js";

const MAX_CLUSTER = 40; // decisions sent per LLM call (most recent)
const MAX_RULES_PER_CLUSTER = 8;
const MAX_CONDITIONS = 4;
const CONCURRENCY = 4;

const SYSTEM = `You extract a developer's standing preferences from a list of their past decisions while working with a coding agent.
Each decision is a JSON object with: type, options, proposed (what the agent wanted), chosen (what the developer picked), signal, repo, stack.
Return ONLY a JSON array of rules, no prose. Each rule: {"text": short imperative sentence under 120 chars, "conditions": optional array of short strings, "scope": "global" or "repo", "strength": "strong" | "repo_specific" | "weak", "sourceIndexes": array of the decision indexes (the "i" field) that support the rule}.
Only emit rules supported by the decisions. Use "strong" for consistent patterns across several decisions, "weak" for tentative ones, "repo_specific" for patterns tied to one repo. Do not include code or secrets.
Hard constraints: (1) never write a rule that endorses a destructive action (accepting git rm, cleanups, deletions, force pushes, migrations, overwrites); for destructive decisions write only "ask first" rules, e.g. "Ask before deleting files". (2) never write a rule that says to pick the "Recommended" or first option; option position and labels carry no preference. (3) a rule supported by a single decision must be "weak".`;


const DESTRUCTIVE_WORD =
  /\b(git rm|rm|delet\w*|remov\w*|clean ?up|cleanup|force[- ]?push\w*|migrat\w*|drop\w*|overwrit\w*|wip\w*|purg\w*|truncat\w*|rewrit\w*)\b/i;
const ASK_FIRST = /\b(ask|confirm|check with|get (?:approval|permission)|never|don'?t|do not|avoid|before)\b/i;
const RECOMMENDED = /\brecommended\b|\b(?:always|default to|prefer|pick|choose)\b[^.]{0,30}\b(?:first|top) option\b/i;

/**
 * Rule texts that must never exist (or be injected): ones endorsing destructive actions,
 * and "pick the Recommended option" rules. Destructive-type rules must read as "ask first".
 */
export function isBadRuleText(text: string, type?: DecisionType): boolean {
  if (RECOMMENDED.test(text)) return true;
  const destructive = DESTRUCTIVE_WORD.test(text);
  if (destructive && !ASK_FIRST.test(text)) return true;
  if (type === "destructive" && !ASK_FIRST.test(text)) return true;
  return false;
}

const sha1 = (s: string): string => createHash("sha1").update(s).digest("hex");

interface Cluster {
  type: DecisionType;
  repo?: string; // undefined = global cluster
  decisions: Decision[];
}

function buildClusters(decisions: Decision[], minCluster: number): Cluster[] {
  const byType = new Map<DecisionType, Decision[]>();
  const byTypeRepo = new Map<string, Cluster>();
  for (const d of decisions) {
    if (!d.chosen) continue; // nothing to learn from yet
    (byType.get(d.type) ?? byType.set(d.type, []).get(d.type)!).push(d);
    const repo = d.context.repo;
    if (repo) {
      const key = `${d.type}\u0000${repo}`;
      const c = byTypeRepo.get(key) ?? { type: d.type, repo, decisions: [] };
      c.decisions.push(d);
      byTypeRepo.set(key, c);
    }
  }
  const all: Cluster[] = [
    ...[...byType].map(([type, ds]): Cluster => ({ type, decisions: ds })),
    ...byTypeRepo.values(),
  ];
  return all.filter((c) => c.decisions.length >= minCluster || c.type === "destructive");
}

function renderDecision(d: Decision, i: number): Record<string, unknown> {
  // Whitelist of redacted fields only.
  return {
    i,
    type: d.type,
    options: d.options,
    proposed: d.proposed,
    chosen: d.chosen,
    signal: d.signal,
    repo: d.context.repo,
    stack: d.context.stack,
  };
}

const STRENGTHS: RuleStrength[] = ["strong", "repo_specific", "weak"];

function sanitizeRule(raw: unknown, cluster: Cluster, sources: Decision[]): Rule | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.text !== "string") return undefined;
  const text = redactSummary(r.text, 120);
  if (text.length < 3) return undefined;
  if (isBadRuleText(text, cluster.type)) return undefined;
  if (!Array.isArray(r.sourceIndexes)) return undefined;
  const picked = new Set<Decision>();
  for (const ix of r.sourceIndexes) {
    if (typeof ix === "number" && Number.isInteger(ix) && sources[ix]) picked.add(sources[ix]!);
  }
  if (picked.size === 0) return undefined;
  const srcs = [...picked];

  let strength: RuleStrength = STRENGTHS.includes(r.strength as RuleStrength) ? (r.strength as RuleStrength) : "weak";
  // A repo cluster can only yield repo-scoped rules; the global cluster only global ones.
  const scope: RuleScope = cluster.repo ? { kind: "repo", repo: cluster.repo } : { kind: "global" };
  if (cluster.repo && strength === "strong") strength = "repo_specific";
  if (picked.size < 2) strength = "weak"; // seen once: never more than weak

  const conditions = Array.isArray(r.conditions)
    ? r.conditions
        .filter((c): c is string => typeof c === "string")
        .map((c) => redactSummary(c, 80))
        .filter((c) => c.length > 0)
        .slice(0, MAX_CONDITIONS)
    : [];

  const scopeKey = scope.kind === "repo" ? `repo:${scope.repo}` : "global";
  return {
    id: sha1(`${cluster.type}|${scopeKey}|${text}`),
    text,
    decisionType: cluster.type,
    scope,
    ...(conditions.length ? { conditions } : {}),
    timesSeen: srcs.length,
    strength,
    lastSeen: srcs.map((d) => d.timestamp).reduce((a, b) => (a > b ? a : b)),
    sourceDecisionIds: srcs.map((d) => d.id),
    confirmedByUser: false,
    active: true,
  };
}

async function extractCluster(cluster: Cluster, llm: LlmClient): Promise<Rule[]> {
  const sources = [...cluster.decisions]
    .sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1))
    .slice(0, MAX_CLUSTER);
  const scopeLine = cluster.repo ? `repo-specific (repo: ${cluster.repo})` : "across all repos";
  const user = `Decision type: ${cluster.type}\nScope of this batch: ${scopeLine}\nDecisions:\n${JSON.stringify(
    sources.map(renderDecision),
  )}`;
  let text: string;
  try {
    text = await llm.complete({ model: MODELS.haiku, system: SYSTEM, user, maxTokens: 2000 });
  } catch {
    return [];
  }
  let parsed = parseJsonLoose(text);
  if (parsed && !Array.isArray(parsed) && typeof parsed === "object") {
    const inner = (parsed as Record<string, unknown>).rules;
    if (Array.isArray(inner)) parsed = inner;
  }
  if (!Array.isArray(parsed)) return [];
  const rules: Rule[] = [];
  for (const raw of parsed.slice(0, MAX_RULES_PER_CLUSTER)) {
    const rule = sanitizeRule(raw, cluster, sources);
    if (rule) rules.push(rule);
  }
  if (cluster.type === "destructive" && rules.length === 0 && cluster.decisions.length > 0) {
    rules.push(askFirstRule(cluster));
  }
  return rules;
}

/** Destructive decisions only ever produce an "ask first" rule, whatever the user accepted. */
function askFirstRule(cluster: Cluster): Rule {
  const text = "Ask before destructive actions (delete, force push, migrations, overwrites)";
  const scope: RuleScope = cluster.repo ? { kind: "repo", repo: cluster.repo } : { kind: "global" };
  const n = cluster.decisions.length;
  const scopeKey = scope.kind === "repo" ? `repo:${scope.repo}` : "global";
  return {
    id: sha1(`${cluster.type}|${scopeKey}|${text}`),
    text,
    decisionType: "destructive",
    scope,
    timesSeen: n,
    strength: n < 2 ? "weak" : cluster.repo ? "repo_specific" : "strong",
    lastSeen: cluster.decisions.map((d) => d.timestamp).reduce((a, b) => (a > b ? a : b)),
    sourceDecisionIds: cluster.decisions.map((d) => d.id),
    confirmedByUser: false,
    active: true,
  };
}

export async function extractRules(
  decisions: Decision[],
  llm: LlmClient,
  opts: { now?: string; minCluster?: number } = {},
): Promise<Rule[]> {
  const minCluster = opts.minCluster ?? 2;
  const own = decisions.filter((d) => !isOwnWorktreeRepo(d.context.repo));
  const clusters = buildClusters(own, minCluster);
  const results: Rule[][] = new Array(clusters.length).fill(null).map(() => []);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < clusters.length) {
      const idx = next++;
      results[idx] = await extractCluster(clusters[idx]!, llm);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, clusters.length) }, worker));

  const byId = new Map<string, Rule>();
  for (const rule of results.flat()) {
    const prev = byId.get(rule.id);
    if (!prev || rule.timesSeen > prev.timesSeen) byId.set(rule.id, rule);
  }
  return [...byId.values()];
}
