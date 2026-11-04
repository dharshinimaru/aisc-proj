/** Seeds done_ness verification rules from the user's labeled result-objections into the local store. */
import { findTranscriptFiles, parseTranscriptFile } from "../ingest/claudeTranscripts.js";
import { extractDecisionsBySession } from "../ingest/decisions.js";
import { openStore } from "../daemon/store.js";
import { loadLabels } from "./labels.js";
import { buildVerificationRules } from "./verificationRules.js";

async function main(): Promise<void> {
  const labels = await loadLabels();
  if (!labels) throw new Error("no audit labels found");
  const decisions = [];
  for (const f of await findTranscriptFiles()) {
    for (const s of extractDecisionsBySession(await parseTranscriptFile(f))) decisions.push(...s.decisions);
  }
  const rules = buildVerificationRules(decisions, new Set(labels.rejects));
  const store = openStore();
  for (const r of rules) store.upsertRule(r);
  store.close();
  console.log(`Stored ${rules.length} verification rules:`);
  for (const r of rules) console.log(`- [${r.strength}, n=${r.timesSeen}] ${r.text}`);
}

main().catch((err: unknown) => {
  console.error(`Failed: ${err instanceof Error ? err.message : "unknown error"}`);
  process.exit(1);
});
