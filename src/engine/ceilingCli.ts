/**
 * One-off CEILING TEST CLI. Sends FULL, UNREDACTED agent summaries, tool results and first
 * prompts to the Anthropic API (your own key). Held in memory only; nothing is written to disk
 * and only aggregate numbers are printed. Refuses to run without an explicit flag.
 */
import { findTranscriptFiles, parseTranscriptFile } from "../ingest/claudeTranscripts.js";
import { extractDecisionsBySession } from "../ingest/decisions.js";
import { createAnthropicLlm } from "./llm.js";
import { applyLabels, loadLabels } from "./labels.js";
import { formatCeilingReport, runCeilingTest } from "./ceilingTest.js";

import { CONSENT_FLAG as FLAG, consentGiven } from "./ceilingGate.js";

async function main(): Promise<void> {
  if (!consentGiven(process.argv)) {
    console.error(
      `Refusing to run. This ceiling test sends full UNREDACTED agent summaries, tool results and first prompts from your transcripts to the Anthropic API using your own key. Only obvious key formats are masked. Nothing is written to disk and only aggregate numbers are printed.\nRe-run with ${FLAG} to proceed.`,
    );
    process.exit(1);
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error("ANTHROPIC_API_KEY is not set. personify uses your own Anthropic key; export it and retry.");
    process.exit(1);
  }
  const files = await findTranscriptFiles();
  console.error(`Found ${files.length} transcript files.`);
  let sessions = [];
  for (const f of files) {
    sessions.push(...extractDecisionsBySession(await parseTranscriptFile(f, { maxToolResultChars: 2000 }), { includeFull: true }));
  }
  sessions.sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
  const labels = await loadLabels();
  if (labels) sessions = applyLabels(sessions, labels);
  else console.error("WARNING: no audit labels found; ground truth is extractor-only.");
  const total = sessions.reduce((n, s) => n + s.decisions.length, 0);
  console.error(`Using ${total} decisions across ${sessions.length} sessions.`);
  const report = await runCeilingTest(sessions, {
    llm: createAnthropicLlm(),
    onProgress: (p) => console.error(`${p.phase} ${p.done}/${p.total}`),
  });
  console.log(formatCeilingReport(report));
}

main().catch((err: unknown) => {
  console.error(`Ceiling test failed: ${err instanceof Error ? err.message : "unknown error"}`);
  process.exit(1);
});
