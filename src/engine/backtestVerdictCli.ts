/**
 * Run the rolling backtest against local Claude Code transcripts. Prints counts and aggregates
 * only; never prints transcript text and never writes files.
 */
import { findTranscriptFiles, parseTranscriptFile } from "../ingest/claudeTranscripts.js";
import { extractDecisionsBySession } from "../ingest/decisions.js";
import { createAnthropicLlm } from "./llm.js";
import { formatReport, runRollingBacktest } from "./backtest.js";

const MIN_DECISIONS = 30;

async function main(): Promise<void> {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error("ANTHROPIC_API_KEY is not set. personify uses your own Anthropic key; export it and retry.");
    process.exit(1);
  }
  const files = await findTranscriptFiles();
  console.log(`Found ${files.length} transcript files.`);
  const sessions = [];
  for (const f of files) sessions.push(...extractDecisionsBySession(await parseTranscriptFile(f)));
  sessions.sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
  const total = sessions.reduce((n, s) => n + s.decisions.length, 0);
  console.log(`Extracted ${total} decisions across ${sessions.length} sessions.`);
  if (total < MIN_DECISIONS) {
    console.error(`Only ${total} decisions (need at least ${MIN_DECISIONS}); not enough history to backtest.`);
    process.exit(1);
  }
  const report = await runRollingBacktest(sessions, {
    llm: createAnthropicLlm(),
    onProgress: (p) => console.error(`session ${p.session}/${p.sessions}, ${p.predictions} predictions so far`),
  });
  console.log("");
  console.log(`LLM calls made: ${report.llmCalls.total} (rules ${report.llmCalls.rules}, predict ${report.llmCalls.predict}, judge ${report.llmCalls.judge})`);
  console.log("");
  console.log(formatReport(report));
}

main().catch((err: unknown) => {
  console.error(`Backtest failed: ${err instanceof Error ? err.message : "unknown error"}`);
  process.exit(1);
});
