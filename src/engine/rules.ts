/**
 * Rule extraction: clusters Decision records and asks Haiku to generalize them into Rules.
 *
 * Privacy: the LLM only ever sees redacted Decision fields (type, options, proposed, chosen,
 * signal, repo, stack). Rules point at decisions by id; they never copy them.
 */
import { createHash } from "node:crypto";
import type { Decision, DecisionType, Rule, RuleScope, RuleStrength } from "../shared/schema.js";
import { redactSummary } from "../ingest/decisions.js";
import { MODELS, parseJsonLoose, type LlmClient } from "./llm.js";

const MAX_CLUSTER = 40; // decisions sent per LLM call (most recent)
const MAX_RULES_PER_CLUSTER = 8;
const MAX_CONDITIONS = 4;
const CONCURRENCY = 4;

const SYSTEM = `You extract a developer's standing preferences from a list of their past decisions while working with a coding agent.
Each decision is a JSON object with: type, options, proposed (what the agent wanted), chosen (what the developer picked), signal, repo, stack.
Return ONLY a JSON array of rules, no prose. Each rule: {"text": short imperative sentence under 120 chars, "conditions": optional array of short strings, "scope": "global" or "repo", "strength": "strong" | "repo_specific" | "weak", "sourceIndexes": array of the decision indexes (the "i" field) that support the rule}.
Only emit rules supported by the decisions. Use "strong" for consistent patterns across several decisions, "weak" for tentative ones, "repo_specific" for patterns tied to one repo. Do not include code or secrets.`;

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
  return rules;
}

export async function extractRules(
  decisions: Decision[],
  llm: LlmClient,
  opts: { now?: string; minCluster?: number } = {},
): Promise<Rule[]> {
  const minCluster = opts.minCluster ?? 2;
  const clusters = buildClusters(decisions, minCluster);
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
