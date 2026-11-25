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

## Benchmarks: what we tested and what it showed

All benchmarks are pre-registered or have a fixed pass rule, score **Brier** (primary; lower is better) with ECE and accuracy as secondary, and use paired per-user differences with 95% bootstrap CIs over users. Reports and raw results live on branch `p1-track-a` under `data/bench*/`.

| # | Benchmark | What it tested | Result |
|---|---|---|---|
| 1 | **GitHub PR review** (213 reviewers, ~100k cached LLM scores, `claude-haiku-5-5`) | The Phase 1 gate. Does Personify (d) beat a frontier LLM given the same history (a)? Does per-user learning beat pooled-only calibration (f)? | **Calibrated beats raw: PASS.** n=25: ΔBrier -0.0065 [-0.0102, -0.0029]; n=50: -0.0094 [-0.0125, -0.0060]; ECE improves about 0.03 to 0.04. **Personal beats pooled: FAIL** (inconclusive at n=50/100/200, and no widening with n). The gain comes from calibration, not per-reviewer learning. |
| 2 | **Pick-a-Pic: personal vs pooled** (654 users, CLIP features, 250 judgments each) | Where taste should matter, does a per-user vector on top of a pooled model help, and does it grow with n? | **PERSONAL PASSES** (pre-registered). ΔBrier(g−g0) about -0.028 at n=50/100/200, widening slope -0.0016 per doubling of n. Caveats: (g0) is handicapped, so quote (g−f) of about -0.022 at n≥50 as the cleaner effect. Most of the gain arrives by about 100 picks. About 30% of the gain is image repetition, not taste. Off-the-shelf PickScore does not beat our pooled baseline. |
| 3 | **Pick-a-Pic: personal model vs frontier vision LLM with history** (60 users, $16.35 LLM spend) | Does the personal taste model (g) beat a frontier vision LLM given the user's history? | **DOES NOT BEAT FRONTIER** (pre-registered). At n=50, ΔBrier(g − L+cal) = -0.0004 [-0.0109, +0.0103]: a tie once the LLM gets the same pooled calibration. (g) does beat the raw LLM (-0.012) because the raw LLM is badly calibrated. A stack (g+L) beats both (-0.01 Brier, exploratory). The LLM costs about $0.003/decision at p50 2.9s / p99 11.4s; (g) costs about $0 and 0.01 ms per decision. |
| 4 | **Instacart "which milk?"** (bench5, 18,750 test users, 549,719 decisions) | Pre-registered. Does a personal model predict which product a shopper buys better than pooled, their own habit, and a frontier LLM with order history? | **Not finished.** The run is in progress and no verdict exists yet. Only the pre-registration is written. |

### What it means for the Phase 1 gate

- **Established:** calibration is what makes a frontier LLM usable as a decision model. Raw LLM probabilities are overconfident and miscalibrated, and per-user calibration fixes much of it (benchmarks 1 and 3).
- **Established:** personalisation helps in a taste domain with rich features and heavy users (benchmark 2), and not in PR review, where a pooled calibrator already captures what a per-reviewer term adds (benchmark 1).
- **Not established:** "Personify beats a frontier LLM given the same history on per-user calibration." It holds against the raw LLM and is a tie against a calibrated one (benchmark 3, n=60, so the interval cannot rule out a gain or loss of about 0.01 Brier). A larger sample is needed, and the stack result suggests combining the two rather than replacing the LLM.
- **Limits:** one dataset per domain, heavy users only, and possible training-data contamination for the LLM.

## Development

```
npm install
npm run typecheck
npm test
npm run build && npm link     # puts `personify` and `personify-hook` on your PATH
personify init
```

`personify` is not published to npm yet, so `npx personify` would fetch an unrelated package with the same name. Use the clone.

**API key.** Learning rules from your history uses your own Anthropic API key. `personify init` asks for it (press Enter to skip), and `personify key set` adds it later. It is stored in `~/.personify/config` with mode 0600 and only sent to Anthropic; `ANTHROPIC_API_KEY` in the environment overrides it. Without a key, hooks and shadow logging still work, but no rules are learned.

**Decision API.** `npm run dev:api` runs it locally on PGlite; see `docs/api-deploy.md`, including `PERSONIFY_ENGINE=local` for a local model with no Anthropic key.

**Answering permission prompts for you (opt-in).** With the Decision API connected, the daemon asks it about every permission prompt in shadow and logs the outcome locally (`~/.personify/permission-log.jsonl`: type, tool name, probability, threshold, outcome; no commands or paths). Once a kind of prompt has a good enough record (50+ answers, 20+ where it would have answered, 90%+ right, none of the last 10 wrong), personify tells you once: a desktop notification, plus `personify status`, `personify inbox` and `personify auto`. Nothing changes until you run `personify auto on <type>`. From then on, a prompt of that kind is answered "allow" only when the API says act; otherwise you see it as usual. Credential access, your red lines, destructive actions and questions to you always ask. Stop or correct an answer it gave and that kind goes back to asking until it earns it again. `personify auto off <type>` or `--all` turns it off.

See `CLAUDE.md` for architecture, contracts, and track assignments.
