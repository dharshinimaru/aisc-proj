/**
 * Label audit: list the rejects the backtest saw (actual) and the rejects it predicted, numbered,
 * redacted, one line each, so the user can say which are real. Prints to the terminal only.
 * The single file written is an index of number -> decision id (hashes, no text) under
 * ~/.personify/audit/, so labels stay attached to stable ids.
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { findTranscriptFiles, parseTranscriptFile, type ParsedTurn as Turn } from "../ingest/claudeTranscripts.js";
import { extractDecisionsBySession, redactSummary } from "../ingest/decisions.js";
import type { Decision } from "../shared/schema.js";
import { createAnthropicLlm } from "./llm.js";
import { runRollingBacktest } from "./backtest.js";
import type { DetailedPrediction } from "./predictor.js";
import { actualOutcome } from "./verdict.js";

const sha1 = (s: string): string => createHash("sha1").update(s).digest("hex");

interface Row {
  n: number;
  group: "actual" | "predicted-only";
  d: Decision;
  predicted?: DetailedPrediction;
  said?: string;
}

async function main(): Promise<void> {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error("ANTHROPIC_API_KEY is not set.");
    process.exit(1);
  }
  const sessions = [];
  const said = new Map<string, string>(); // decision id -> redacted human text (display only)
  for (const f of await findTranscriptFiles()) {
    const turns: Turn[] = await parseTranscriptFile(f);
    for (const t of turns) if (t.isHuman) said.set(sha1(`${t.sessionId}:${t.uuid}`), redactSummary(t.text, 80));
    sessions.push(...extractDecisionsBySession(turns));
  }
  sessions.sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));

  const scored = new Map<string, { d: Decision; p: DetailedPrediction }>();
  await runRollingBacktest(sessions, {
    llm: createAnthropicLlm(),
    onProgress: (p) => console.error(`session ${p.session}/${p.sessions}`),
    onScored: ({ decision, predicted }) => scored.set(decision.id, { d: decision, p: predicted }),
  });

  const isReject = (d: Decision): boolean => {
    const a = actualOutcome(d);
    return a.kind === "verdict" && a.verdict === "reject";
  };
  const all = [...scored.values()];
  const actual = all.filter((x) => isReject(x.d));
  const predOnly = all.filter((x) => x.p.verdict === "reject" && !isReject(x.d));

  const rows: Row[] = [
    ...actual.map((x, i): Row => ({ n: i + 1, group: "actual", d: x.d, predicted: x.p, said: said.get(x.d.id) })),
    ...predOnly.map((x, i): Row => ({ n: actual.length + i + 1, group: "predicted-only", d: x.d, predicted: x.p, said: said.get(x.d.id) })),
  ];

  const line = (r: Row): string => {
    const day = r.d.timestamp.slice(0, 10);
    const model = r.predicted ? `${r.predicted.verdict}@${r.predicted.rawConfidence.toFixed(2)}` : "-";
    const you = r.said ?? r.d.chosen ?? "";
    return `${String(r.n).padStart(2)}. [${day} ${r.d.type}] agent: ${r.d.proposed ?? "-"} | you: "${you}" | extractor: ${r.d.signal} | model: ${model}`;
  };
  console.log(`\nA. ACTUAL rejects per the extractor (${actual.length}); "model:" shows what the predictor said`);
  for (const r of rows.filter((r) => r.group === "actual")) console.log(line(r));
  console.log(`\nB. Predicted rejects that the extractor labelled accept/other (${predOnly.length})`);
  for (const r of rows.filter((r) => r.group === "predicted-only")) console.log(line(r));
  const overlap = actual.filter((x) => x.p.verdict === "reject").length;
  console.log(`\n(${overlap} of the actual rejects were also predicted as rejects, so the unique list is ${rows.length}.)`);

  const dir = join(homedir(), ".personify", "audit");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "reject-audit-index.json");
  await writeFile(file, JSON.stringify(rows.map((r) => ({ n: r.n, id: r.d.id, group: r.group })), null, 2));
  console.log(`Index of number -> decision id (hashes only, no text) saved to ${file}`);
}

main().catch((err: unknown) => {
  console.error(`Audit failed: ${err instanceof Error ? err.message : "unknown error"}`);
  process.exit(1);
});
