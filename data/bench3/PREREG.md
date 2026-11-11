# Pre-registration: does our personal taste model beat a frontier vision LLM that sees the user's past picks? (Pick-a-Pic v2, bench3)

**Status: FROZEN at the commit that adds this file. Written before any LLM call and before any bench3 result (LLM output, or any
score of any predictor on the bench3 sample) was read or computed.** Deviations from this document go under "Deviations" in
`data/bench3/report.md` with the reason; the verdict is computed exactly as specified in section 9.

Date registered: 2026-11-10. Author: Track A (benchmark + calibration). Builds on `data/bench2/PREREG.md` (same users, folds,
test windows, embeddings, fits); anything not restated here is as in bench2.

## 1. Question and hypothesis

bench2 showed the personal model (g) beats the pooled model (f) on Pick-a-Pic. The Phase 1 gate is stronger: beat a *frontier LLM
given the same history*. **H1:** at n = 50 past picks, (g) has lower Brier than a frontier vision LLM (given the user's last 50 picks
in context) after that LLM's probabilities are given the same kind of pooled calibration that (f) and (g) get.

## 2. Data, sample, windows

* Same data as bench2: the 654 users with ≥ 250 non-tie judgments, each user's first 250 judgments ordered by (`created_at`, `ranking_id`),
  test window = judgments 201–250 (T = 50), n past picks = judgments 201−n … 200. Same 10 folds (`default_rng(20261110)`).
* **Sample: 60 users**, drawn by `src/bench/pickapic/b3_sample.py` (committed with this file; output `data/bench3/sample.json`, which lists the
  users, folds and the 250 ranking ids of each; it contains no labels). 6 users per fold, drawn without replacement from the fold's
  users with `numpy.random.default_rng(20261111)`, folds in order 0…9. The draw used only user ids, fold assignment and judgment order.
* **Checkpoints: n ∈ {0, 10, 50}.** Per user and checkpoint 50 test items → 60 × 3 × 50 = 9,000 LLM calls at full size.
* Images: only those the sample needs (history judgments 151–250 of each user, i.e. 100 judgments × 2 images) are downloaded from the
  parquet shards of the mirror in bench2 (revision `f602d48e244a68f04e9bcb6ca2a9ed5bcb578576`), located through the row group / row index kept in
  `data/bench2/cache/meta_v2.parquet`. Row groups are read whole (HTTP range requests); no label column is used from them. The label for each
  judgment comes from the bench2 feature table (`y`: 1 iff image 0 preferred), as in bench2.

## 3. Predictors (each outputs P(user picks image 0))

* **(g)** the bench2 personal model, **same fits, not refit**. Its per-judgment test predictions come from
  `data/bench2/cache/results_rerun.json.preds.npz` (the output of `src/bench/pickapic/run.py`, same seeds). Before use, the Brier per user
  and n of this file must equal `data/bench2/results.json` for every sampled user to within 1e-6; if not, the registered `results.json` numbers
  win for the user-level Brier and the discrepancy is reported.
* **(f)** the bench2 pooled model (Platt-calibrated), same source.
* **(L)** `claude-sonnet-5-5`, one independent call per test item. Prompt (frozen):
  * *system:* "You predict which of two AI-generated images a particular person prefers for a given text prompt. You are shown some of this
    person's past choices (prompt, two images, and which one they picked), then a new pair. Use the past choices to infer this person's
    taste and any habit (e.g. a preference for a side). Reply with only a JSON object {"p_image0": x}, where x is your probability, between
    0.01 and 0.99, that the person picks Image 0 for the new pair."
  * *user, n ≥ 1:* the n past judgments oldest → newest, each as: `Past choice i of n`, `Prompt: <caption>`, `Image 0:` <image>, `Image 1:` <image>,
    `The person chose: Image c`; a `cache_control: ephemeral` breakpoint on the last block of the history; then the new pair as
    `New pair`, `Prompt: <caption>`, `Image 0:` <image>, `Image 1:` <image>, `What is the probability that the person picks Image 0?`.
  * *user, n = 0:* `No past choices are available for this person.` then the new pair as above.
  * Images: JPEG, longest side ≤ 256 px (aspect kept, LANCZOS), quality 85, base64. Image 0 / Image 1 keep the dataset's positions,
    identical to what (g) is given. Images are displayed in the dataset order; nothing is shuffled.
  * Call settings: structured output (`output_config.format` JSON schema `{p_image0: number}`), `thinking: {"type": "between_tools"}` (thinking off;
    `disabled` is rejected for this model), no sampling parameters (non-default values are rejected), `max_tokens` 300. **No server-side fallback**
    (the model under test must be the model that answers). SDK `max_retries` 4.
  * Output handling: `p` clipped to [0.01, 0.99]. A response that cannot be parsed, or a `refusal`/`max_tokens` stop, is retried once; if it still fails
    the item gets p = 0.5 and is **counted and reported** (with a sensitivity table that drops those items from every predictor).
  * Caching: each (user, n) group's first call is made alone (writes the history cache), the remaining 49 calls then run concurrently; a
    prompt-level response cache on disk (key = SHA-256 of model + the full request body) makes reruns free and ensures one answer per prompt.
    `usage` (input / cache-write / cache-read / output tokens) and wall-clock are logged per call.
* **(L+cal)** (L) with pooled Platt calibration: `p = σ(a·logit(p_L) + b)`, one `(a, b)` per checkpoint n, unregularised logistic fit of the label on
  `logit(p_L)` over the 50 test items of **all sampled users in other folds** (cross-fit by fold: the user's own fold never contributes; 54 users,
  2,700 points). This is the fair version; it gets the same *kind* of pooled calibration (f) has, from fewer users.
* **(g+L)** *exploratory only, outside the verdict*: logistic regression of the label on `[logit(g), logit(L+cal)]` with intercept, fit per n on other
  folds, cross-fit identically.
* **(z)**, **(pos)** (0.5; own position rate) are reported as reference rows as in bench2.

## 4. Metrics and intervals

* Per user and checkpoint, over the 50 test items: Brier (primary), accuracy (p = 0.5 counts 0.5), ECE (10 equal-width bins), as bench2.
  Population values are means over the sampled users (60 unless cut, §6).
* Paired differences per user then averaged: **ΔBrier(g − L+cal)** (primary), and for description ΔBrier(g − L), ΔBrier(g − f), ΔBrier(L+cal − f),
  also ΔECE and Δaccuracy.
* Intervals: non-parametric bootstrap over **users**, 10,000 resamples, `default_rng(1)`, 95% percentile intervals; the same resamples for every statistic.
* Also reported: pooled ECE over all of a checkpoint's items (secondary), per-fold means, number of users on each side of 0.

## 5. Cost and latency reporting, per decision

* **(L):** USD per call from logged tokens at list prices (Sonnet 5.5: input $2.00/MTok, cache write 5-min $2.50/MTok, cache read $0.10/MTok,
  output $10.00/MTok), reported separately for the first (cache-writing) call and the cached calls, and averaged per decision per n.
  Latency per call (p50, p99 of the API wall-clock, cached calls and first calls separately, at each n). Calls answered from the on-disk response
  cache are excluded from latency.
* **(g):** $0 API cost. Latency: wall-clock on this machine (Apple M5 Pro) of (i) fitting the user's vector `v_u` from n past judgments (L-BFGS MAP,
  bench2 `pap_core.fit_v`, with the standardised features of the real user, the fold's `a_g`, `b_g`, `τ²` from `results_rerun.json`, and the offset
  set to `b_g` because the pooled score `s_f` needs the pooled weights, which bench2 does not persist; this affects the value iterations, not the
  problem size) and (ii) scoring one item (a 768-d dot product). Per-decision latency = (i)/50 + (ii) when amortised over the 50-item window,
  and (i)+(ii) un-amortised. **Not included for either side:** obtaining the CLIP embedding of the two images for (g) (precomputed in the benchmark;
  in production an additional step), and network time for (g) served over an API. The report says so.
* Cost/latency numbers are descriptive and not part of the verdict.

## 6. Cost control

* **Hard cap `--max-cost 40` USD** (actual spend, from logged usage, metered live; the run stops before a call that would exceed the cap and the report says
  so). Before any spend, a **cache-aware dry-run estimate** is computed from the real thumbnails (pixel area → tokens ≈ w·h/750 per image; caption
  tokens ≈ characters/4; ~60 tokens fixed overhead per judgment; ~40 output tokens per call), assuming 1 cache write + 49 cache reads per (user, n ≥ 1)
  group, and shown to the user. **No LLM call is made until the user has seen the estimate.**
* **If the estimate exceeds the cap, cut users, never checkpoints.** Cutting rule (deterministic): remove users one at a time, always from the
  fold currently holding the most remaining users (ties: the lowest fold number), taking the user listed *last* for that fold in `sample.json`; this
  keeps the strata balanced. Repeat until the estimate × 1.25 (safety margin) is at or below the cap. All three checkpoints are kept for every
  remaining user.

## 7. Not in scope / constraints

* No tuning on the sample. The prompt, calibration, sample and rules above are fixed; there is no prompt iteration, no second prompt, no model comparison
  (one model, one prompt). If the run fails for infrastructure reasons it is resumed from the response cache, not re-prompted.
* The API key is read from `~/.personify/anthropic_key` inside the script, never exported, printed or logged; the report does not contain request
  bodies, only counts, tokens and costs.

## 8. Known limitations, stated up front

* **n = 60 users × 50 items** is a small sample: the interval at n = 50 will be wide, and a "does not beat" verdict can mean "not shown at this size".
* **(g) uses ~850k other users' judgments through its pooled weights, (L) sees none**; (L+cal) gets only 54 × 50 items of pooled calibration. This is the
  intended comparison (a product with a pooled model vs. a frontier LLM given the user's history), not a matched-information one.
* **(g) is an embedding model on precomputed CLIP vectors; (L) sees 256-px thumbnails.** Thumbnails lower (L)'s visual fidelity (chosen for cost).
* **Image repetition:** about 14% of test items contain an image seen in the user's first 200 judgments (bench2 report). Both predictors can use it; not removed.
* **Contamination:** Pick-a-Pic is public and may be in (L)'s training data; this cannot be measured here.
* Position of the thumbnails in the prompt (image 0 first) matches the dataset; any LLM side bias is a property of (L) and is corrected only through Platt.
* Single prompt, single sample at the API's default sampling; per-item noise is not averaged.

## 9. Pre-registered verdict

**TASTE MODEL BEATS FRONTIER if and only if, at n = 50, mean ΔBrier(g − L+cal) < 0 and the upper bound of its 95% user-bootstrap interval is < 0.**
Otherwise **TASTE MODEL DOES NOT BEAT FRONTIER** (reported with the sign and interval so a "not shown" is distinguishable from "loses").
n = 0 and n = 10, (g+L), accuracy, ECE, cost and latency are reported alongside and do not enter the verdict. The report states the verdict in one line.

## 10. Observed before registering (no results among them)

User ids, fold assignments, judgment ordering and counts (to draw the sample); the bench2 code and the (committed) bench2 report; the shard row-group
index in the metadata file; Anthropic list prices and API behaviour from the API reference. The per-judgment predictions of (g)/(f) in
`results_rerun.json.preds.npz` and the labels were **not** read for the bench3 sample; one registered-vs-rerun equality check of bench2's own aggregate
Brier (first user in the file, n = 50, (g)) was run to confirm the rerun is the same fit, which does not involve the sample or any LLM output.
