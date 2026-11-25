# Proposal: AIC as a local Stage 1 engine

Status: draft for discussion with the repo owner. Nothing here changes `src/shared/` or `db/schema.sql`.

## What AIC is

AIC is a separate project (github.com/jz6424/aic-safety-model, Python) building the same thing as
Personify from the other end: a small open-weight model that runs on the user's own machine.

- Qwen3.5-4B, frozen, with LoRA "role adapters". The first role is **safety**: P(the user would
  approve this agent action). A second LoRA, the **risk rater**, labels each action
  low / medium / high / irreversible.
- It scores declared options in one forward pass (option-letter scoring), so it already returns
  typed answers, the same rule as here.
- Gate: act only when P(allow) clears the threshold; high-risk actions need P(allow) ≥ 0.95;
  irreversible actions and a short always-ask list always ask.
- Trained on synthetic personas (not anyone's real data), then fitted per user from their own decisions.

Results so far, all on synthetic decisions except the last line (pre-registered tests, scored once):

| Test | Risky wrong acts | Needless asks |
| --- | --- | --- |
| Clean test #3, 2,400 decisions, rated risk | 0 | 32.7% |
| Same test, true risk label (upper bound) | 0 | 27.3% |
| Shadow mode, 130 real permission prompts | 0 (caught both rejections) | 37% |

The remaining gap is the risk rater being over-cautious. Two rejections in 130 real decisions is far too
few to claim a catch rate.

## Where it fits

`DecisionEngine` in `src/shared/decision.ts` already says "frontier model at Stage 0, adapters at
Stage 1, fine-tuned open-weight model at Stage 2". AIC is that Stage 1/2 engine. Everything above the
engine stays Personify's: calibration, the dial, the API, the outcome store, the hook daemon and Nod.

```
hook daemon / agents ──► Decision API ──► engine ──► calibrator ──► dial
                                          │
                          FrontierEngine (Stage 0, cloud)
                          LocalEngine ──HTTP──► AIC server on 127.0.0.1 (Qwen + adapters)
```

## What this PR adds

- `src/core/engine/local.ts`: `LocalEngine implements DecisionEngine`. It POSTs the same data the
  frontier engine puts in its prompt to a scoring server on a loopback address and validates the reply
  with the existing `toRawScores`. Same guarantees as `FrontierEngine`: refusals before any call, typed
  answers only, `why` templated from verified preferences (server text is never shown), errors throw so
  callers fail open. Non-loopback URLs are refused unless `allowRemote` is set.
- `test/core/localEngine.test.ts`.
- Not wired into `src/api/factory.ts`. No behavior change for anything deployed.

Wire protocol `aic.engine/v1`:

```jsonc
// POST {url}/v1/score
{ "protocol": "aic.engine/v1", "domain": "approvals", "state": {...}, "context": "...",
  "questions": { "allow": { "type": "noul", "instructions": "..." } },
  "verified_preferences": [{ "i": 0, "text": "..." }] }
// 200
{ "answers": { "allow": { "yes": 0.91 } }, "supporting": [0], "engine_version": "qwen3.5-4b+safety-v7" }
```

## Proposed next steps

1. **AIC side:** a small Python server in the AIC repo that implements `aic.engine/v1` with the
   safety adapter and risk rater (runs on the PC's RTX 4070 now, the Mac later).
2. **Benchmark before wiring:** run `LocalEngine` as one more predictor in `src/bench/github`, next to
   the calibrated frontier LLM. That is the Phase 2 gate question ("beats a frontier LLM given the
   same history") asked of this engine, and it gives AIC real eval data it lacks.
3. **Dogfood in shadow:** let the hook daemon call the local engine in shadow next to the frontier one,
   and compare on the same outcomes.
4. **Data:** map AIC's `aic.decision/v1` records onto `DecisionRecord` / `OutcomeRecord` so existing
   decisions carry over. Use Personify's calibrator and redaction instead of AIC's own.

## Questions for the owner

1. CLAUDE.md puts adapters/fine-tuning out of scope until the Phase 2 gate. Is a not-wired engine
   client plus a benchmark run acceptable before then, or should this wait on a branch?
2. **Local-first vs cloud.** AIC keeps raw state and history on the user's machine. With the API on
   Vercel, the local engine only works where the API runs locally (daemon, dev, a self-hosted API).
   Is a local API mode in scope, or should the engine be called from the daemon side?
3. **Risk as a first-class input.** AIC's biggest safety gain came from giving the model the action's
   risk level and putting a 0.95 floor on high-risk actions. Here the dial gives one threshold per
   domain. Would you consider a per-risk threshold in the contract (a `src/shared/` change), or should
   the floor live inside the engine for now?
4. Where should the Python server live long-term: this repo (e.g. `engines/aic/`) or the AIC repo?
