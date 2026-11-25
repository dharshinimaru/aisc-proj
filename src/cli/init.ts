/**
 * `personify init`: the onboarding flow. Orchestrates steps 1-7.
 *
 * Product rule: onboarding makes NO accuracy claims. Prediction quality is unproven, so the
 * flow reports only what was found and learned, then starts in SHADOW mode.
 */
import { createAuditLog } from "../ingest/privacy/audit.js";
import { createAnthropicLlm, type LlmClient } from "../engine/llm.js";
import { resolveAnthropicKey } from "../sdk/anthropicKey.js";
import { openStore, type Store } from "../daemon/store.js";
import type { AutonomySetting, DecisionType, RedLine, UserSettings } from "../shared/schema.js";
import { apiKeyStep, type KeyChecker } from "./apiKey.js";
import { consentStep } from "./consent.js";
import { connectStep, type ConnectResult } from "./connect.js";
import { realDaemon, type DaemonControl } from "./daemonControl.js";
import { detect, renderDetection } from "./detect.js";
import type { CliEnv } from "./env.js";
import type { Prompter } from "./io.js";
import { redLinesStep, withCredentialLine } from "./redlines.js";
import { pushbackPatterns, renderPushback, reviewRules } from "./review.js";
import { persistLearned, renderScan, scan } from "./scan.js";

export const USER_ID = "local";

export const DECISION_TYPES: DecisionType[] = [
  "library_choice",
  "scope",
  "file_placement",
  "ask_or_proceed",
  "destructive",
  "done_ness",
];

export interface InitDeps {
  io: Prompter;
  env: CliEnv;
  daemon?: DaemonControl;
  /** Returns undefined when no API key is available. */
  llm?: () => LlmClient | undefined;
  openStore?: (path: string) => Store;
  pathVar?: string;
  /** Checks a pasted Anthropic key (default: one request to Anthropic). */
  checkKey?: KeyChecker;
}

export interface InitResult {
  completed: boolean;
  connect?: ConnectResult;
  rules: number;
  decisions: number;
  includedRepos: string[];
}

function defaultLlm(env: CliEnv): LlmClient | undefined {
  try {
    return createAnthropicLlm(resolveAnthropicKey({ dir: env.personifyDir })?.key);
  } catch {
    return undefined;
  }
}

export function buildSettings(existing: UserSettings | undefined, redLines: RedLine[], includedRepos: string[]): UserSettings {
  return {
    userId: USER_ID,
    confidenceThreshold: existing?.confidenceThreshold ?? 0.9,
    preferAskOverGuess: existing?.preferAskOverGuess ?? true,
    redLines: withCredentialLine(redLines), // locked: can't be dropped, even by a re-run
    escalation: existing?.escalation ?? { desktop: true },
    shareAnonymousDecisions: existing?.shareAnonymousDecisions ?? false,
    includedRepos,
  };
}

/** Sets every decision type to shadow, without overriding a mode already chosen. */
export function ensureShadowMode(store: Store): void {
  const have = new Set(store.listAutonomy().map((a) => a.decisionType));
  for (const decisionType of DECISION_TYPES) {
    if (have.has(decisionType)) continue;
    const a: AutonomySetting = { decisionType, mode: "shadow", sampleSize: 0 };
    store.upsertAutonomy(a);
  }
}

export function doneScreen(connect: ConnectResult | undefined): string[] {
  const connected = connect?.connected.length ?? 0;
  return [
    "Step 7/7  Done",
    "",
    "  Mode: SHADOW",
    ...(connected > 0
      ? [
          "  ACTIVE: injects your goal, rules and red lines at session start; asks agents to verify once before finishing; holds red-line actions for your approval.",
          "  SHADOW: predicts your decisions and records them, but never answers for you.",
        ]
      : ["  Personify has learned your rules but is not connected to any agent yet.", "  Run `personify init` again to connect when you're ready."]),
    "",
    "  personify status       what it has learned and what it's doing",
    "  personify inbox        decisions made for you, escalations, drift caught",
    "  personify forget       delete one rule, or `forget --all` to wipe everything",
    "  personify disconnect   remove the hooks (your data stays until you forget it)",
  ];
}

export async function runInit(deps: InitDeps): Promise<InitResult> {
  const { io, env } = deps;
  const daemon = deps.daemon ?? realDaemon;
  const empty: InitResult = { completed: false, rules: 0, decisions: 0, includedRepos: [] };

  io.print("personify init");
  io.print();

  // 1. Detect
  const detection = await detect(env);
  for (const l of renderDetection(detection, env)) io.print(l);
  const anyAgent = Object.values(detection.agents).some(Boolean);
  if (!anyAgent) {
    io.print();
    io.print("  No supported agent found (Claude Code, Cursor, Codex). Install one, then run `personify init` again.");
    return empty;
  }
  io.print();

  // 2. Consent + repos (the audit log is only created once something is actually read)
  const audit = createAuditLog({ path: env.auditPath });
  const consent = await consentStep(io, detection.repos, env);
  if (!consent.consented) return empty;
  io.print();

  // 3. Scan
  io.print("Step 3/7  Learn from your history");
  if (consent.includedRepos.length > 0 && !deps.llm) {
    await apiKeyStep(io, env, deps.checkKey);
    io.print();
  }
  const llm = consent.includedRepos.length > 0 ? (deps.llm ? deps.llm() : defaultLlm(env)) : undefined;
  const scanned = await scan({ env, audit, detection, includedRepos: consent.includedRepos, ...(llm ? { llm } : {}) });
  for (const l of renderScan(scanned)) io.print(l);
  io.print();

  // 4. Review rules + pushback
  io.print("Step 4/7  What I learned");
  for (const l of renderPushback(pushbackPatterns(scanned.decisions))) io.print(l);
  io.print();
  const rules = await reviewRules(io, scanned.rules);
  io.print();

  const store = (deps.openStore ?? openStore)(env.dbPath);
  try {
    persistLearned(store, scanned.decisions, rules);

    // 5. Red lines
    const redLines = await redLinesStep(io);
    store.saveSettings(buildSettings(store.getSettings(USER_ID), redLines, consent.includedRepos));
    ensureShadowMode(store);
    io.print();

    // 6. Connect
    const connect = await connectStep(io, env, { claude_code: detection.agents.claudeCode, cursor: detection.agents.cursor, codex: detection.agents.codex }, daemon, deps.pathVar);
    io.print();

    // 7. Done
    for (const l of doneScreen(connect)) io.print(l);
    return { completed: true, connect, rules: rules.length, decisions: scanned.decisions.length, includedRepos: consent.includedRepos };
  } finally {
    store.close();
  }
}
