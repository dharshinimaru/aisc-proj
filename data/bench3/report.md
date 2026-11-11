# Pick-a-Pic bench3: personal taste model (g) vs a frontier vision LLM with the user's history in context

## Verdict (pre-registered, `data/bench3/PREREG.md` section 9): **TASTE MODEL DOES NOT BEAT FRONTIER**

At n = 50: ΔBrier(g − L+cal) = -0.0004, 95% user-bootstrap CI [-0.0109, +0.0103] (32 of 60 users favour (g), 28 favour (L+cal)). Rule: mean < 0 and CI upper bound < 0. The interval includes 0.

60 users (full sample, no cut), 50 test items each, checkpoints n = 0, 10, 50; bootstrap over users, 10,000 resamples, seed 1.

## Learning-curve table (means over users)

| predictor | Brier n=0 | acc n=0 | ECE n=0 | Brier n=10 | acc n=10 | ECE n=10 | Brier n=50 | acc n=50 | ECE n=50 |
|---|---|---|---|---|---|---|---|---|---|
| (z) 0.5 | 0.2500 | 0.500 | 0.156 | 0.2500 | 0.500 | 0.156 | 0.2500 | 0.500 | 0.156 |
| (pos) own side rate | 0.2500 | 0.500 | 0.156 | 0.2653 | 0.576 | 0.190 | 0.2395 | 0.613 | 0.133 |
| (f) pooled | 0.1937 | 0.698 | 0.180 | 0.1937 | 0.698 | 0.180 | 0.1937 | 0.698 | 0.180 |
| (g) personal | 0.1952 | 0.704 | 0.193 | 0.1776 | 0.733 | 0.172 | 0.1721 | 0.734 | 0.168 |
| (L) LLM raw | 0.2034 | 0.674 | 0.213 | 0.1848 | 0.705 | 0.192 | 0.1841 | 0.706 | 0.195 |
| (L+cal) LLM + pooled Platt | 0.1837 | 0.700 | 0.169 | 0.1745 | 0.725 | 0.166 | 0.1725 | 0.728 | 0.170 |
| (g+L) stack, exploratory | 0.1747 | 0.726 | 0.167 | 0.1661 | 0.743 | 0.169 | 0.1626 | 0.744 | 0.153 |

## Paired differences, mean [95% CI] (negative = first is better for Brier and ECE; positive = first is better for accuracy)

| comparison | metric | n=0 | n=10 | n=50 |
|---|---|---|---|---|
| g − L+cal | brier | +0.0115 [-0.0030, +0.0268] | +0.0031 [-0.0070, +0.0137] | -0.0004 [-0.0109, +0.0103] |
| g − L+cal | ece | +0.0244 [+0.0051, +0.0442] | +0.0058 [-0.0108, +0.0234] | -0.0017 [-0.0157, +0.0127] |
| g − L+cal | acc | +0.005 [-0.032, +0.039] | +0.008 [-0.019, +0.033] | +0.006 [-0.018, +0.031] |
| g − L | brier | -0.0082 [-0.0213, +0.0047] | -0.0072 [-0.0173, +0.0035] | -0.0120 [-0.0222, -0.0015] |
| g − L | ece | -0.0196 [-0.0380, -0.0010] | -0.0205 [-0.0366, -0.0043] | -0.0269 [-0.0440, -0.0100] |
| g − L | acc | +0.030 [-0.008, +0.067] | +0.028 [-0.002, +0.057] | +0.028 [+0.001, +0.056] |
| g − f | brier | +0.0015 [-0.0031, +0.0061] | -0.0161 [-0.0211, -0.0114] | -0.0216 [-0.0289, -0.0145] |
| g − f | ece | +0.0131 [+0.0018, +0.0244] | -0.0079 [-0.0208, +0.0052] | -0.0117 [-0.0248, +0.0011] |
| g − f | acc | +0.006 [-0.014, +0.025] | +0.035 [+0.018, +0.052] | +0.036 [+0.017, +0.055] |
| L+cal − f | brier | -0.0100 [-0.0238, +0.0036] | -0.0192 [-0.0316, -0.0073] | -0.0212 [-0.0341, -0.0090] |
| L+cal − f | ece | -0.0113 [-0.0293, +0.0070] | -0.0137 [-0.0333, +0.0057] | -0.0100 [-0.0303, +0.0101] |
| L+cal − f | acc | +0.001 [-0.031, +0.034] | +0.027 [-0.005, +0.059] | +0.030 [-0.002, +0.063] |
| g+L − L+cal | brier | -0.0090 [-0.0156, -0.0028] | -0.0084 [-0.0135, -0.0031] | -0.0099 [-0.0155, -0.0044] |
| g+L − L+cal | ece | -0.0016 [-0.0132, +0.0104] | +0.0031 [-0.0076, +0.0138] | -0.0164 [-0.0261, -0.0065] |
| g+L − L+cal | acc | +0.026 [+0.010, +0.043] | +0.018 [+0.002, +0.035] | +0.016 [+0.001, +0.031] |
| g+L − g | brier | -0.0205 [-0.0319, -0.0101] | -0.0115 [-0.0186, -0.0047] | -0.0095 [-0.0162, -0.0031] |
| g+L − g | ece | -0.0260 [-0.0434, -0.0087] | -0.0027 [-0.0172, +0.0108] | -0.0147 [-0.0268, -0.0030] |
| g+L − g | acc | +0.022 [-0.004, +0.050] | +0.010 [-0.005, +0.027] | +0.009 [-0.007, +0.026] |

## Pooled ECE (all items of the checkpoint together, secondary)

| predictor | n=0 | n=10 | n=50 |
|---|---|---|---|
| (f) pooled | 0.025 | 0.025 | 0.025 |
| (g) personal | 0.048 | 0.041 | 0.025 |
| (L) LLM raw | 0.126 | 0.101 | 0.103 |
| (L+cal) LLM + pooled Platt | 0.025 | 0.026 | 0.024 |

## ΔBrier(g − L+cal) by fold (n = 50, 6 users per fold)

| fold | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 |
|---|---|---|---|---|---|---|---|---|---|---|
| mean | +0.009 | -0.010 | +0.015 | -0.010 | -0.005 | -0.024 | +0.002 | +0.016 | +0.000 | +0.002 |

## LLM response failures and sensitivity

54 (user, n, item) keys share an identical prompt with another item and reuse its single stored answer (pre-registered one answer per prompt); they are scored, not failures. Items imputed to p = 0.5 (unparseable, refusal or max_tokens after one retry; or missing): n=0: 0/3000, n=10: 0/3000, n=50: 0/3000.


## Cost and latency per decision

### (L) frontier LLM, measured from logged usage (list prices, PREREG section 5)

| n | calls | $/decision mean | first call $ | cached call $ | latency p50 (cached) | p99 (cached) | p50 (first) | p99 (first) | mean cache-read tok | mean uncached input tok |
|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 2982 | $0.00141 | $0.00141 | $0.00141 | 1.38s | 2.46s | 1.37s | 2.78s | 0 | 640 |
| 10 | 2982 | $0.00119 | $0.00872 | $0.00103 | 1.45s | 3.15s | 1.73s | 3.72s | 3139 | 291 |
| 50 | 2982 | $0.00288 | $0.03733 | $0.00218 | 2.85s | 11.36s | 3.48s | 6.26s | 14355 | 291 |

Total actual LLM spend for the 8946 distinct API responses of this report: **$16.35** (cap $40.00). Pre-registered pre-run estimate from real thumbnail sizes: full sample $16.69 (x1.25 margin $20.86), kept-user estimate $16.69.
Latency is the API wall-clock of the call that produced each response (responses are stored; reruns do not re-measure).

### (g) personal model: $0 API cost; measured CPU latency on this machine (Apple M5 Pro), 20 sample users, timing only (synthetic labels, offset = b_g; see PREREG section 5)

| n | fit v_u: p50 / p99 | score one item: p50 | per-decision, amortised over 50 items |
|---|---|---|---|
| 0 | 0.0 / 0.0 ms | 0.000 ms | 0.00 ms |
| 10 | 0.3 / 1.8 ms | 0.001 ms | 0.01 ms |
| 50 | 0.5 / 0.6 ms | 0.001 ms | 0.01 ms |

Excluded for both sides: for (g), computing the CLIP embeddings of the two images (precomputed in the benchmark; an extra production step) and any network hop.

## Checks and notes

* bench2 rerun predictions vs registered `results.json`: maximum |ΔBrier| over 60 users x 3 n x 5 predictors = 2.45e-08 (PREREG requires ≤ 1e-6).
* (g) and (f) are the bench2 fits, not refit. (L+cal) and (g+L) are cross-fit by fold on the 60-user sample (54 users, 2,700 items per fit).
* Limitations are as in PREREG section 8: small sample (wide intervals), (g) has pooled training on ~850k judgments that (L) does not, (L) sees 256-px thumbnails, ~14% of test items share an image with the history, possible training-data contamination.

## Deviations from the pre-registration

1. **Image source:** the per-image S3 URLs were tested first (20 of 20 returned HTTP 403), so thumbnails came from streaming the 4,364 needed row groups of the parquet shards (about 154 GB read; only the 12,000 256-px thumbnails and 6,000 captions were kept). The page-level decoder was not built.
2. **Identical prompts share one answer:** 54 (user, n, item) keys (18 per checkpoint) have a request body identical to another item's (same caption, images and history), so by the pre-registered one-answer-per-prompt cache they reuse one stored response. They are scored normally and counted as 0 failures. Cost and latency tables count each distinct API response once.
3. **Smoke test:** the 3 smoke-test calls (user 3294, n = 10 items 0 and 1, n = 0 item 0) used the final prompt and are part of the run through the response cache; no prompt was changed after seeing any output.
4. **Spend:** live meter $16.41 (includes calls retried or cached); the report's per-response sum is $16.35. Estimate from real thumbnails was $16.69 (cap $40; no users cut).
5. **Zero genuine LLM failures** (no refusal, unparseable or max_tokens response), so the p = 0.5 imputation never applied.

## How to read this verdict

1. **Not shown, not lost.** At n = 50 the personal model (g) and the calibrated LLM (L+cal) are tied: ΔBrier −0.0004, CI [−0.0109, +0.0103], 32 vs 28 users. With 60 users the interval cannot exclude a gain or a loss of about 0.01 Brier either way. The pre-registered verdict is "does not beat".
2. **Calibration decides it.** The raw LLM (L) is clearly worse than (g) at every n (n = 50: ΔBrier(g − L) −0.0122 [−0.0225, −0.0016]; pooled ECE 0.102 vs 0.025). Giving (L) the same kind of pooled Platt step that (f) and (g) have removes the gap. The fair comparison is the registered one.
3. **The LLM is a strong baseline without any pooled training:** (L+cal) beats the pooled model (f) by 0.021 Brier at n = 50 and is already better than (f) at n = 0 (−0.0098, CI includes 0), with no training data of its own. (g) is ahead of (f) by 0.022 at n = 50, matching bench2.
4. **The two are complementary (exploratory, outside the verdict):** the cross-fit stack (g+L) beats both (g) by 0.0093 [−0.0160, −0.0029] and (L+cal) by 0.0101 [−0.0157, −0.0044] at n = 50, and beats (L+cal) at n = 0 and 10 as well.
5. **Cost and latency:** (L) costs about $0.0029 per decision at n = 50 (first call of a window $0.037, cached $0.0022), p50 latency 2.9 s, p99 11.4 s; (g) costs $0 in API terms and about 0.01 ms per decision of CPU once the image embeddings exist (embedding computation not measured).
6. Gate implication: on this sample the Phase 1 claim "beats a frontier LLM given the same history on per-user calibration" is **not demonstrated**; (g) beats the uncalibrated LLM, ties the calibrated one. A larger sample would be needed to separate them, and the stack suggests combining rather than replacing.
