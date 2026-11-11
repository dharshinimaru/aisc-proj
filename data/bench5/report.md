# bench5 report: which product will they buy? (Instacart, personal model vs pooled, habit and frontier LLM)

## Verdicts (n = 30, 95% user-bootstrap interval excludes 0)

* **V1 PERSONAL MATTERS** (Δ Brier g − g0 < 0, all 18,726 test users with ≥ 1 decision): **YES**, Δ = -0.0016 [-0.0018, -0.0015]
* **V2 BEATS HABIT** (Δ Brier g − e < 0, all test users): **YES**, Δ = -0.0283 [-0.0291, -0.0276]
* **V3 BEATS FRONTIER** (Δ Brier g − L+cal < 0, LLM sample of 90 users): **YES**, Δ = -0.0298 [-0.0411, -0.0192]

## ΔBrier at every checkpoint (negative = first model better; mean [95% CI])

| n | V1 g − g0 | V2 g − e | V3 g − L+cal (sample) |
|---|---|---|---|
| 0 | -0.0000 [-0.0000, +0.0000] | -0.0010 [-0.0012, -0.0007] | -0.0365 [-0.0453, -0.0277] |
| 3 | -0.0032 [-0.0034, -0.0030] | -0.0027 [-0.0034, -0.0021] | -0.0301 [-0.0470, -0.0143] |
| 10 | -0.0035 [-0.0037, -0.0032] | -0.0113 [-0.0119, -0.0107] | -0.0225 [-0.0342, -0.0109] |
| 30 | -0.0016 [-0.0018, -0.0015] | -0.0283 [-0.0291, -0.0276] | -0.0298 [-0.0411, -0.0192] |

Widening slope of (g − g0) per doubling of n (OLS on log2 n over n = 3, 10, 30, per user): **+0.00046 [+0.00039, +0.00053]** (negative = the personal gain grows with history).

## Decision set

Test users with ≥ 1 decision: 18,726 of 18,750. Decisions per checkpoint: 549,719. Truth = "other" rate (test): n=0: 0.417, n=3: 0.241, n=10: 0.172, n=30: 0.136.

(order, aisle) groups in test windows: 727,833; excluded (2+ items): 178,114 (0.245); window orders with ≥ 1 such aisle: 0.764.

## Full test set: all predictors (mean over users; 95% CI on the user mean of Brier)

| n | predictor | Brier | 95% CI | log loss | top-1 | ECE pooled | ECE per-user mean |
|---|---|---|---|---|---|---|---|
| 0 | p | 0.7601 | [0.7578, 0.7624] | 2.1799 | 0.4328 | 0.0342 | 0.2549 |
| 0 | last | 0.7601 | [0.7578, 0.7624] | 2.1799 | 0.4328 | 0.0342 | 0.2549 |
| 0 | e | 0.7601 | [0.7578, 0.7624] | 2.1799 | 0.4328 | 0.0342 | 0.2549 |
| 0 | g0 | 0.7591 | [0.7571, 0.7613] | 2.1784 | 0.4327 | 0.0179 | 0.2467 |
| 0 | g | 0.7591 | [0.7571, 0.7613] | 2.1784 | 0.4327 | 0.0179 | 0.2467 |
| 3 | p | 0.9384 | [0.9363, 0.9405] | 3.0488 | 0.2641 | 0.2096 | 0.2976 |
| 3 | last | 0.6604 | [0.6575, 0.6633] | 1.9041 | 0.5518 | 0.0709 | 0.2237 |
| 3 | e | 0.5965 | [0.5938, 0.5992] | 1.6205 | 0.5721 | 0.0284 | 0.2188 |
| 3 | g0 | 0.5969 | [0.5942, 0.5996] | 1.6197 | 0.5710 | 0.0147 | 0.2219 |
| 3 | g | 0.5937 | [0.5910, 0.5964] | 1.6101 | 0.5714 | 0.0128 | 0.2183 |
| 10 | p | 1.0112 | [1.0093, 1.0131] | 3.3953 | 0.1973 | 0.2802 | 0.3348 |
| 10 | last | 0.6533 | [0.6501, 0.6565] | 1.9550 | 0.5727 | 0.0985 | 0.2105 |
| 10 | e | 0.5461 | [0.5435, 0.5487] | 1.4275 | 0.6046 | 0.0490 | 0.2101 |
| 10 | g0 | 0.5382 | [0.5354, 0.5411] | 1.4095 | 0.6078 | 0.0263 | 0.2016 |
| 10 | g | 0.5348 | [0.5320, 0.5376] | 1.3980 | 0.6099 | 0.0257 | 0.1978 |
| 30 | p | 1.0543 | [1.0525, 1.0561] | 3.5827 | 0.1609 | 0.3217 | 0.3636 |
| 30 | last | 0.6681 | [0.6647, 0.6714] | 2.0607 | 0.5700 | 0.1232 | 0.2074 |
| 30 | e | 0.5514 | [0.5486, 0.5540] | 1.4169 | 0.5892 | 0.0151 | 0.2067 |
| 30 | g0 | 0.5247 | [0.5219, 0.5275] | 1.3438 | 0.6122 | 0.0149 | 0.1954 |
| 30 | g | 0.5230 | [0.5202, 0.5258] | 1.3365 | 0.6127 | 0.0214 | 0.1936 |

### Paired ΔBrier among baselines (full test set)

| n | e − p | last − e | g0 − e |
|---|---|---|---|
| 0 | +0.0000 [+0.0000, +0.0000] | +0.0000 [+0.0000, +0.0000] | -0.0010 [-0.0012, -0.0007] |
| 3 | -0.3419 [-0.3457, -0.3381] | +0.0639 [+0.0628, +0.0651] | +0.0004 [-0.0001, +0.0010] |
| 10 | -0.4651 [-0.4689, -0.4613] | +0.1072 [+0.1056, +0.1088] | -0.0078 [-0.0084, -0.0073] |
| 30 | -0.5029 [-0.5068, -0.4991] | +0.1167 [+0.1148, +0.1187] | -0.0267 [-0.0274, -0.0259] |

### Users on each side of 0, ΔBrier(g − g0) and (g − e), and per-fold means (n = 30)

* g − g0: 11,105 users better, 7,621 worse, 0 equal
* g − e: 13,553 users better, 5,173 worse, 0 equal
* per-fold mean of g − g0: -0.0018, -0.0011, -0.0014, -0.0015, -0.0015, -0.0016, -0.0018, -0.0015, -0.0024, -0.0016
* per-fold mean of g − e: -0.0291, -0.0274, -0.0279, -0.0282, -0.0274, -0.0287, -0.0294, -0.0275, -0.0296, -0.0279

## LLM sample (90 users from 91 kept after the cost cut; 10,800 decisions over 4 checkpoints)

| n | predictor | Brier | 95% CI | log loss | top-1 | ECE pooled |
|---|---|---|---|---|---|---|
| 0 | p | 0.7722 | [0.7375, 0.8063] | 2.2207 | 0.4196 | 0.0551 |
| 0 | last | 0.7722 | [0.7375, 0.8063] | 2.2207 | 0.4196 | 0.0551 |
| 0 | e | 0.7722 | [0.7375, 0.8063] | 2.2207 | 0.4196 | 0.0551 |
| 0 | g0 | 0.7692 | [0.7375, 0.8002] | 2.2147 | 0.4200 | 0.0115 |
| 0 | g | 0.7692 | [0.7375, 0.8002] | 2.2147 | 0.4200 | 0.0115 |
| 0 | L | 0.8394 | [0.8247, 0.8539] | 2.4425 | 0.3985 | 0.1727 |
| 0 | L+cal | 0.8057 | [0.7771, 0.8340] | 2.3619 | 0.4045 | 0.0128 |
| 0 | S (exploratory) | 0.7704 | [0.7399, 0.8003] | 2.2174 | 0.4205 | 0.0263 |
| 3 | p | 0.9501 | [0.9206, 0.9794] | 3.0486 | 0.2583 | 0.2090 |
| 3 | last | 0.6838 | [0.6393, 0.7261] | 1.9822 | 0.5387 | 0.0859 |
| 3 | e | 0.6124 | [0.5712, 0.6532] | 1.6743 | 0.5633 | 0.0469 |
| 3 | g0 | 0.6090 | [0.5683, 0.6496] | 1.6692 | 0.5677 | 0.0232 |
| 3 | g | 0.6060 | [0.5655, 0.6467] | 1.6578 | 0.5669 | 0.0216 |
| 3 | L | 0.6972 | [0.6712, 0.7227] | 1.8935 | 0.5387 | 0.2288 |
| 3 | L+cal | 0.6361 | [0.5989, 0.6728] | 1.7408 | 0.5366 | 0.0250 |
| 3 | S (exploratory) | 0.6020 | [0.5621, 0.6422] | 1.6424 | 0.5674 | 0.0229 |
| 10 | p | 1.0328 | [1.0060, 1.0591] | 3.4517 | 0.1843 | 0.2886 |
| 10 | last | 0.6754 | [0.6286, 0.7210] | 2.0212 | 0.5590 | 0.1100 |
| 10 | e | 0.5591 | [0.5210, 0.5962] | 1.4440 | 0.5976 | 0.0507 |
| 10 | g0 | 0.5557 | [0.5145, 0.5966] | 1.4417 | 0.6034 | 0.0373 |
| 10 | g | 0.5523 | [0.5106, 0.5933] | 1.4303 | 0.6050 | 0.0514 |
| 10 | L | 0.6173 | [0.5862, 0.6476] | 1.6303 | 0.5819 | 0.1771 |
| 10 | L+cal | 0.5747 | [0.5365, 0.6127] | 1.5159 | 0.5867 | 0.0279 |
| 10 | S (exploratory) | 0.5485 | [0.5075, 0.5886] | 1.4205 | 0.6069 | 0.0374 |
| 30 | p | 1.0791 | [1.0531, 1.1052] | 3.6524 | 0.1443 | 0.3329 |
| 30 | last | 0.6836 | [0.6340, 0.7325] | 2.1340 | 0.5629 | 0.1291 |
| 30 | e | 0.5489 | [0.5102, 0.5872] | 1.4013 | 0.5965 | 0.0265 |
| 30 | g0 | 0.5271 | [0.4863, 0.5676] | 1.3438 | 0.6152 | 0.0141 |
| 30 | g | 0.5223 | [0.4811, 0.5633] | 1.3289 | 0.6204 | 0.0207 |
| 30 | L | 0.5826 | [0.5490, 0.6155] | 1.5095 | 0.6015 | 0.1462 |
| 30 | L+cal | 0.5522 | [0.5119, 0.5924] | 1.4279 | 0.6031 | 0.0434 |
| 30 | S (exploratory) | 0.5204 | [0.4795, 0.5609] | 1.3223 | 0.6245 | 0.0199 |

### Paired ΔBrier on the sample (mean [95% CI])

| n | g − L+cal | g − L | L+cal − e | L+cal − g0 | S − g | g − e | g − g0 |
|---|---|---|---|---|---|---|---|
| 0 | -0.0365 [-0.0453, -0.0277] | -0.0703 [-0.0882, -0.0524] | +0.0335 [+0.0240, +0.0429] | +0.0365 [+0.0277, +0.0453] | +0.0012 [-0.0001, +0.0026] | -0.0030 [-0.0066, +0.0006] | -0.0000 [-0.0000, +0.0000] |
| 3 | -0.0301 [-0.0470, -0.0143] | -0.0913 [-0.1132, -0.0699] | +0.0236 [+0.0077, +0.0412] | +0.0271 [+0.0109, +0.0442] | -0.0040 [-0.0073, -0.0007] | -0.0065 [-0.0152, +0.0024] | -0.0030 [-0.0060, +0.0001] |
| 10 | -0.0225 [-0.0342, -0.0109] | -0.0651 [-0.0816, -0.0488] | +0.0157 [+0.0030, +0.0287] | +0.0190 [+0.0071, +0.0310] | -0.0038 [-0.0071, -0.0003] | -0.0068 [-0.0153, +0.0019] | -0.0035 [-0.0063, -0.0007] |
| 30 | -0.0298 [-0.0411, -0.0192] | -0.0603 [-0.0744, -0.0468] | +0.0032 [-0.0088, +0.0159] | +0.0251 [+0.0141, +0.0366] | -0.0019 [-0.0044, +0.0006] | -0.0266 [-0.0372, -0.0160] | -0.0048 [-0.0072, -0.0024] |

Fitted calibration (a = temperature on log p, b = bias on the "other" slot), per checkpoint, mean over the 10 cross-fit folds: n=0: a=1.07, b=0.75; n=3: a=1.63, b=-0.05; n=10: a=1.51, b=-0.27; n=30: a=1.39, b=-0.37.

## Cost and latency per decision

LLM records: 10,800 calls; failed parses after retry (uniform fallback): 0; calls retried: 0.

| n | mean USD / decision | first (cache-writing) call USD | cached call USD | latency p50 s (cached) | p99 s (cached) | p50 s (first) | p99 s (first) | output tokens (mean) |
|---|---|---|---|---|---|---|---|---|
| 0 | $0.00254 | $0.00251 | $0.00254 | 1.73 | 3.20 | 1.74 | 16.70 | 92 |
| 3 | $0.00194 | $0.00409 | $0.00187 | 1.69 | 5.13 | 1.71 | 1.97 | 92 |
| 10 | $0.00220 | $0.00726 | $0.00202 | 1.59 | 2.41 | 1.73 | 2.41 | 92 |
| 30 | $0.00286 | $0.01593 | $0.00241 | 1.60 | 2.27 | 1.73 | 2.26 | 92 |

Total LLM spend on the run (from logged usage, includes the 3 smoke-test calls): $25.73 (cap $40; estimate for the kept users was $31.89).

(g): $0 API cost. Single-thread CPU on this machine (Apple M-series), 200 random test users per row:

| n | per-user history features ms | per-user fit ms (p99) | score one decision ms (p99, incl. feature build) | training events / user |
|---|---|---|---|---|
| 3 | 1.1 | 0.3 (0.5) | 0.08 (0.11) | 17 |
| 10 | 3.9 | 0.4 (0.7) | 0.08 (0.09) | 57 |
| 30 | 11.8 | 0.8 (1.5) | 0.09 (0.11) | 162 |

Size of (g): pooled weights 17 floats per (n, fold); per-user state 19 floats (76 bytes); shared tables: PCA-16 product embeddings 3.2 MB, 384-d 76 MB; MiniLM-L6 model (~90 MB) only needed to embed new product names. Embedding lookup is precomputed; network time is not included.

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

