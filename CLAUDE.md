# personify

A live model of the user's intent that keeps coding agents on course while they're away. It answers agents' questions the way the user would, catches drift, restores intent after compaction, carries memory across sessions, and escalates only what it can't predict or can't undo.

## Rules for every agent

- **Never modify `src/shared/` (schema.ts, api.ts, contracts.ts) without asking.** All three tracks build against it. If you need a change, stop and propose it.
- **Work only inside your track's folders** (see below). Don't edit another track's files.
- **The hook shim must fail open.** Any error, timeout, or bad response → exit 0, no output. Never break the user's agent.
- **Privacy is a hard requirement, not a feature.** Never store raw code or raw prompt text. Store Decision records and Rules only. Never read `.env*`, credentials, keys, auth files, shell history, browser data.
- **Daemon binds to 127.0.0.1 only.**
- Write tests for everything (vitest, in `test/`). Run `npm run typecheck && npm test` before calling anything done.
- Small, focused commits. Imperative commit messages.

## Stack

TypeScript (strict, ESM, NodeNext) · Node ≥20 · SQLite via better-sqlite3 · sqlite-vec for retrieval · node:http or Fastify for the daemon · Ink for terminal UI · @anthropic-ai/sdk (user's own key): Haiku for detection/extraction/summaries, Sonnet for prediction and drift scoring · vitest.

Add runtime dependencies only when your component needs them.

## Architecture

```
agent hook ─▶ personify-hook (src/hook) ─POST /event─▶ daemon (src/daemon)
                                                          │ normalize
                                                          ▼
   [1] detector ▶ [2] retriever ▶ [3] predictor ▶ [4] calibrator ▶ [5] gate   (src/engine)
                                                          │ HookAction
                                                          ▼ format (per agent)
agent ◀── stdout / exit code ◀── shim ◀── NativeHookOutput
alongside: [6] drift monitor · [7] context keeper · [8] learner
```

Contracts: `src/shared/api.ts` (shim ↔ daemon), `src/shared/contracts.ts` (engine components), `src/shared/schema.ts` (all data types).

## Key Claude Code hook mechanics

| Feature | Hook | Output |
|---|---|---|
| Auto-answer a text question | `Stop` | `{"decision":"block","reason":"<answer>"}` → agent continues |
| Auto-answer a structured question | `PreToolUse` matching `AskUserQuestion` | deny with the predicted answer as reason |
| Auto-approve permissions | `PermissionRequest` | allow/deny per prediction + red lines |
| Redirect drift | `PreToolUse` | deny with reason pointing back to the goal |
| Re-inject after compaction | `PreCompact` snapshot → `SessionStart` (source `compact`) | stdout is added to context |
| Memory in new sessions | `SessionStart` (startup/resume) | stdout is added to context |
| Capture task goal | `UserPromptSubmit` | store a Task |
| Observe | `PostToolUse` | log only |

Always respect `stop_hook_active` on Stop to avoid infinite loops. Verify Cursor's output formats against its docs; they differ from Claude Code's.

## Tracks

### Track A — Engine (`src/engine/`, `src/ingest/` parsers)
Day 1: transcript parser → Decision records → rule extraction → predictor → **backtest number** (learn on sessions >30 days old, predict the last 30). Day 2: calibrator, gate, learner. Day 3: drift monitor.

### Track B — Plumbing (`src/daemon/`, `src/hook/`)
Day 1: daemon + SQLite store + Claude Code event normalizer + native output formatter. Day 2: Cursor (and Codex watch-only) normalizers/formatters, installers that merge into `~/.claude/settings.json` / `~/.cursor/hooks.json` with backups, context keeper wiring. Day 3: escalation (desktop notification + Slack webhook).

### Track C — Product (`src/cli/`, `src/ingest/privacy.ts`)
Day 1: privacy pipeline (slice → redact → extract), `.intentignore`, audit log. Day 2: `personify init` full onboarding flow. Day 3: `inbox`, `status`, `forget`, `disconnect`, autonomy dial.

## Day 3 definition of done

1. Clean install on a fresh machine in under 6 minutes.
2. Backtest number shown during onboarding.
3. One real decision auto-answered correctly, one drift caught, one context re-injection after compaction.
4. `personify forget --all` leaves nothing behind.
