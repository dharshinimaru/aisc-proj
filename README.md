# personify

**A live model of your intent that keeps your coding agents on course while you're away.**

Start your agents, leave, and come back to finished work plus a short list of the decisions that actually needed you.

## The problem

Long-running coding agents lose your intent. Instructions go in once at the start, then get diluted:

- **Drift:** each step looks reasonable, but 40 steps later the agent is building something you didn't ask for.
- **Bad judgment calls:** on ambiguity, it picks a reasonable option that isn't *yours*.
- **Interruptions:** it stops to ask things you've answered a dozen times, or sits blocked on a permission prompt.
- **Context loss:** compaction drops earlier decisions ("don't touch X").
- **No memory across sessions:** every new session re-learns your codebase and preferences.

## Scale

The pain grows with how long an agent runs without you and how many you run at once. Heavy users running several agents in parallel are capped by their own attention: every agent either interrupts them or guesses wrong, so they can't delegate more than they can supervise.

## Why this approach

- **Hooks are the only place** you can both see and change agent behavior, across vendors (Claude Code, Cursor, Codex).
- **A calibrated model of you** is the only thing that can safely answer in your place. It acts only when it would be right, and escalates everything else.
- **Your intent lives outside the agent,** so it survives compaction, new sessions, and switching agents.
- **Cross-agent, per-person decision data** (what the agent proposed, what you chose, whether it held up) is something no single agent vendor has.

## How it works

1. `npx personify init` scans your local agent history and git (locally, redacted), shows what it learned, lets you fix it, and proves its accuracy by replaying your last 30 days.
2. It installs hooks into your agents. They fail open, and start watch-only.
3. In shadow mode it predicts every decision while you keep answering. Once a decision type hits 90%+, it offers to take it over.
4. Your inbox shows what it decided, what it caught, and the few calls that need you.

## Privacy

Runs locally. Reads only your messages, agent questions, and corrections. Redacts secrets and personal info before processing. Stores rules and decision records, never transcripts or code. Never reads `.env`, credentials, keys, auth files, shell history, or browser data. `personify forget --all` wipes everything.

## Development

```
npm install
npm run typecheck
npm test
npm run dev:daemon
```

See `CLAUDE.md` for architecture, contracts, and track assignments.
