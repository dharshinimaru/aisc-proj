## How to read the verdicts

* **All three pre-registered verdicts are YES at n = 30**, but they are not equally strong.
* **V1 is real but tiny.** Per-user parameters improve Brier by 0.0016 (0.3%) over the pooled model, with 11,105 users better and 7,621 worse. The gain is consistent across folds.
  It is **largest at n = 3 and 10 (−0.0032, −0.0035) and smaller at n = 30**. The pre-registered "widening" slope is **+0.00046 per doubling (CI above 0): the personal gain does not widen with history, it narrows.**
  The dev runs predicted this; the hypothesis that more history widens the personal advantage is not supported here. The per-user vector over product-name embeddings was the part that failed on dev
  (it overfit); what survived is mostly per-user loyalty / variety-seeking weights plus a small taste term for products the user has not bought yet.
* **V2 is large and mostly not "personal".** (g) beats the user's own frequency habit by 0.028 at n = 30, but (g0), the pooled model, already beats the habit baseline by 0.027. The gain over habit
  comes from pooled structure (recency, days since last bought, product similarity, how likely "other" is given how many distinct products the user buys), not from per-user parameters.
* **V3 is YES, and again mostly through the pooled model.** g − L+cal = −0.030 = (g − g0) −0.005 + (g0 − L+cal) −0.025. The frontier LLM with 30 orders of history, after pooled calibration, is statistically
  tied with the plain habit baseline (L+cal − e = +0.003 [−0.009, +0.016]); raw (L) is worse than both and over-confident (pooled ECE 0.146 vs 0.014 for g0 on the sample). Calibration helps L by 0.030 Brier (0.5826 to 0.5522).
  Sample: 90 users (see deviations), so the interval is wide, but it excludes 0 at every checkpoint. The exploratory stack (S) adds nothing reliable over (g) at n = 30 (−0.002 [−0.004, +0.001]).
* At n = 0 nobody has history; all models sit near the popularity base rate (Brier 0.76), and the LLM is worse (0.81 after calibration).
* **(p) is a weak baseline at n ≥ 3 by construction** (its "other" mass does not adapt to n); (e) and (last) are the meaningful baselines, and (last) is clearly worse than (e).

## What this means for a voice shopping agent

* **Most of the value is repeat-buying structure, and a small pooled model captures it for free.** A 17-weight model with per-user state of 19 floats runs in ~0.1 ms per decision plus ~1 ms to fit a user from 30 orders on one CPU core;
  the LLM costs $0.002 to $0.003 per decision and takes ~1.7 s at p50. For "the usual milk?" the cheap model is better *and* better calibrated.
* **Top-1 is right about 61 to 62% of the time at n = 30 and the truth is a product outside the 20 options 13.6% of the time.** A voice agent should confirm rather than silently buy when confidence is lower, which needs calibrated
  confidence: (g) and (g0) are well calibrated (pooled ECE 0.01 to 0.05), the raw LLM is not.
* **Per-user personalisation of *which* product is a second-order effect here** (≈ 0.3% of Brier on top of a pooled model that already uses the user's own purchase counts and recency). Do not build the product case on it from this
  benchmark; build it on calibrated, cheap repeat-purchase prediction plus honest "ask / act" thresholds. The personal part may matter more for new-product taste than for repeat staples, but this data cannot show it
  (the taste term is only used for products the user has not bought, and those are few).
* **Caveats that matter for the product:** Instacart orders are anonymised, with no prices, brands or stock; a voice agent also sees the spoken request ("the oat one"), which carries far more information than any history.
  The task excludes multi-item same-aisle purchases (24.5% of groups). The LLM got one prompt, names only, and its history format was my choice; a better-engineered prompt or tools may close part of the gap to (g0).

## Deviations from PREREG

1. **Day of week is shown as "day N" (0 to 6), not "Tue".** The dataset does not document which code is which weekday; the PREREG's "Tue 10:00" was an example of the format.
2. **LLM sample is 90 users, not 100.** The re-based cost estimate (measured tokens were 1.78× the chars/3.2 heuristic; applied to the whole prompt, which over-states the fixed part) was $34.56 for 100 users, ×1.25 = $43.20 > $40, so
   the registered cut rule removed 9 users (kept 91, strata 9 or 10 per fold, all four checkpoints kept). One kept user has no single-item decisions in their window and contributes nothing. **Actual spend was $25.73** (including the 3 smoke calls and 102 calls from a
   first attempt that stalled), so the cap was not binding; the cut was a consequence of the conservative estimate, as registered.
3. **The first LLM attempt stalled** (48 requests hung under the SDK default 600 s timeout after 102 calls). I stopped it, set the client `timeout=60`, and resumed from the response cache. No prompt or setting that affects answers changed; no call was retried by the script.
4. **`features.py` changed after the PREREG commit by one additive return value** (candidate product ids, needed to render the options as text). No computed value changed, and the model was run before that edit with the committed code.
   `llm.py` smoke test used the first sampled user that has decisions (the first listed user has none).
5. **Test run restarts:** the first run of `run_test.py` was killed and restarted (I mistook a long single-threaded fit for a hang); same code, same seeds, nothing was read from the killed run.
6. **Output tokens were ~92 per call (estimate assumed 140),** and the response format always parsed on the first try: 0 failures, 0 retries, so the sensitivity table the PREREG promised for failed items is empty.
7. The report's ECE per user is a mean of per-user ECEs from ~29 decisions each (0.2 to 0.3 even for well-calibrated models); the pooled ECE is the meaningful number.
8. Dev-stage design changes made **before** registering are listed in PREREG sections 4 and 10; none were made after.
