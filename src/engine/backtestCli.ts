/**
 * Run the backtest against local Claude Code transcripts. Prints counts and aggregates only;
 * never prints transcript text and never writes files.
 */
import { findTranscriptFiles, parseTranscriptFile } from "../ingest/claudeTranscripts.js";
import { extractDecisions } from "../ingest/decisions.js";
import { createAnthropicLlm } from "./llm.js";
import { formatReport, runBacktest } from "./backtest.js";
import type { Decision } from "../shared/schema.js";

async function main(): Promise<void> {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error("ANTHROPIC_API_KEY is not set. personify uses your own Anthropic key; export it and retry.");
    process.exit(1);
  }
  const files = await findTranscriptFiles();
  console.log(`Found ${files.length} transcript files.`);
  const decisions: Decision[] = [];
  for (const f of files) {
    decisions.push(...extractDecisions(await parseTranscriptFile(f)));
  }
  console.log(`Extracted ${decisions.length} decisions.`);
  if (decisions.length === 0) {
    console.error("No decisions found; nothing to backtest.");
    process.exit(1);
  }
  const report = await runBacktest(decisions, { llm: createAnthropicLlm() });
  console.log("");
  console.log(formatReport(report));
}

main().catch((err: unknown) => {
  console.error(`Backtest failed: ${err instanceof Error ? err.message : "unknown error"}`);
  process.exit(1);
});
