# personify

Personify is a personal decision model for AI agents. Agents ask typed questions about a specific person (`POST /v1/decide`) and get decisions with calibrated confidence. They report what actually happened (`POST /v1/report_outcome`), and the model learns from every outcome.

Source of truth: "Personify — Technical Spec" (Nov 8, 2026). **We are building Phase 1, "Prove it"**: frontier engine + API, per-user calibration, the GitHub PR benchmark, founder dogfooding. Gate to Phase 2: **Personify beats a frontier LLM given the same history, on per-user calibration.**

**Nod is a web application** (not a native app). In Phase 1 it is founder-only: the daily check-in deck, the autonomy dial, the trust meter and grants ("Sign in with Nod"). It runs on the same Decision API and every swipe is an explicit outcome label. Public launch, the warm-up quiz for new users and the monthly mirror wait for later phases.

Out of scope until its gate passes: public Nod sign-up, the design-partner rollout, per-decision billing, SOC 2, in-cloud enterprise deploys, adapters/fine-tuning. Don't build them.

## Rules for every agent

- **Never modify `src/shared/` or `db/schema.sql` without asking.** Every track builds against `src/shared/decision.ts` (API + engine + calibration contract) and `db/schema.sql`. If you need a change, stop and propose it.
- **Work only inside your track's folders** (see below).
- **Typed answers only.** The engine scores declared options; it never generates free text for callers except the short `why`.
- **Decisions, not data.** API responses never contain the user's history, preferences or profile. Only `GET /v1/profile/{user}/export` returns them, to the user.
- **Outcome store is append-only.** Never UPDATE or DELETE `decisions` / `outcomes`, except `DELETE /v1/profile/{user}`.
- **Verification before learning.** A lesson enters user state only after repeat outcomes confirm it (support ≥ 3, contradictions ≤ 1/3 of support).
- **Keep the reward honest.** Shadow decisions and holdout users are logged and scored but never shown or acted on.
- **Secrets:** API keys are hashed at rest; never log keys, raw state, or `context`. No `.env` reads in tests.
- **No predictions on protected attributes**; refuse domains for credit, hiring or housing decisions about third parties.
- Tests for everything (vitest, `test/`). Tests use PGlite (in-process Postgres), never a real database. Run `npm run typecheck && npm test` before calling anything done.
- Small, focused commits. Imperative messages.

## Stack

TypeScript (strict, ESM, NodeNext) · Node ≥20 · Next.js (App Router) for the Nod web app in `web/` · Hono for the HTTP API (runs on Node and Vercel) · Postgres (Neon in prod, `@electric-sql/pglite` in tests/dev) · `@anthropic-ai/sdk` for the Stage 0 engine (Haiku for cheap questions, Sonnet when needed) · vitest.

## Architecture

```
agents (SDK / HTTP)    founder dogfood (hook daemon → SDK)    Nod web app (web/: deck, dial, trust meter, grants)
        │ decide / report_outcome / profile
        ▼
src/api      Decision API: auth (agent keys), grants, rate limits, dials, audit
        │
src/core     engine (frontier, swappable) → calibration (per user, pooled prior) → action (dial threshold)
             user state (verified preferences) · outcome store (append-only)
        │
src/pipeline weekly: refit pooled priors, distill lessons, eval gates vs holdout, staged engine rollout
src/bench    GitHub PR benchmark: per-reviewer chronological splits, baselines, learning curves
```

## Tracks

### Track A — Benchmark + calibration (`src/bench/`, `src/core/calibration/`)
GitHub PR benchmark (the Phase 1 gate) and the hierarchical calibrator it measures.

### Track B — Decision API + core (`src/api/`, `src/core/engine/`, `src/core/state/`, `src/core/store/`)
HTTP service, Stage 0 frontier engine, user state, outcome store, grants/export/delete.

### Track C — SDK, dogfood, pipeline (`src/sdk/`, `src/pipeline/`, `src/daemon/`, `src/engine/`, `src/cli/`)
TypeScript SDK, wiring the existing coding-agent hook daemon to the API as the first client (founder dogfooding), and the weekly pipeline.

### Track D — Nod web app (`web/`)
Next.js app on Vercel: daily check-in deck (swipe yes / no / "not like that" + quick chips → report_outcome, signal explicit), per-domain autonomy dial, trust meter ("Agents acted N times. Asked you M."), grants list with one-tap revoke, export and delete. Shows reasons (`why`), never probabilities or calibration. Talks only to the Decision API (user-scoped endpoints); no direct DB access.

The existing hook daemon (`src/daemon`, `src/hook`, `src/engine`, `src/ingest`) is the dogfood client. Keep its fail-open guarantees: any API error → agent default behavior.

## Phase 1 definition of done

1. `decide` → `report_outcome` loop works end to end against a deployed API; p50/p99 latency and cost per decision are measured and reported.
2. Per-user calibration updates within seconds of an outcome; ECE per user is reported.
3. GitHub PR benchmark runs on ≥ 50 reviewers with learning curves at 0/10/50/200 past outcomes, against (a) frontier LLM + history in context and (c) per-repo base rate.
4. Founder dogfooding: every coding-agent decision event calls `decide` in shadow and reports an outcome.
5. Export and delete work and are tested.
6. Nod (founder-only) is deployed: the deck shows every `ask` from the last 24 hours, each swipe becomes an outcome, and the trust meter reflects real counts.
