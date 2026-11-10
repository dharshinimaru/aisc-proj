# Pick-a-Pic: does personal beat pooled where taste should matter?

## Verdict (pre-registered): **PERSONAL PASSES**

Rule (data/bench2/PREREG.md §8): for each n ∈ {50, 100, 200} mean ΔBrier(g−g0) < 0 with the 95% CI upper bound < 0, **and** the widening slope (per doubling of n) < 0 with its CI upper bound < 0.

| check | result | ΔBrier(g−g0) mean [95% CI] | holds |
|---|---|---|---|
| n = 50 | ΔBrier(g−g0) < 0 and CI excludes 0 | -0.02765 [-0.03131, -0.02417] | yes |
| n = 100 | ΔBrier(g−g0) < 0 and CI excludes 0 | -0.02844 [-0.03234, -0.02481] | yes |
| n = 200 | ΔBrier(g−g0) < 0 and CI excludes 0 | -0.02852 [-0.03269, -0.02453] | yes |
| widening | slope per doubling of n < 0 and CI excludes 0 | -0.00158 [-0.00214, -0.00100] | yes |

654 users evaluated (each with first 250 non-tie judgments; test window = judgments 201–250; checkpoints n = 0, 10, 25, 50, 100, 200); 10 user-level folds; bootstrap over users, 10,000 resamples, seed 1.

## How to read this verdict

The verdict above is computed exactly as pre-registered. Five things a reader needs in order to interpret it:

1. **The (g0) control is handicapped, so (g−g0) overstates the effect.** (g0) is not identical to the standard pooled model (f) (PREREG §5 says so up front): its intercept and slope come from the hierarchical fit in which the per-user vectors absorb part of the signal (fold 0: `a_g` 1.050, `b_g` −0.313 versus `a_f` 1.006, `b_f` 0.019). As a result (g0) scores Brier 0.1989 against (f)'s 0.1924 at every n, and at n = 0, where (g) = (g0), (g) is *worse* than (f) by 0.0065 [0.0051, 0.0080]. The size of (g−g0) therefore includes about 0.0065 of (g0)'s self-inflicted loss. **(g−f) is the cleaner effect size:** −0.0151 at n = 10, −0.0192 at n = 25, −0.0211 at n = 50, −0.0219 at n = 100 and −0.0220 at n = 200, every 95% interval excluding 0, with accuracy up 2.3 to 2.9 points. The pre-registered pass does not depend on this (both comparisons pass), but quote (g−f) for magnitude.
2. **The widening is real in the registered sense and decelerating.** The slope is −0.00158 per doubling of n [−0.00214, −0.00100]. It is the same for (g−g0) and (g−f) because (f) and (g0) do not depend on n. The gain arrives mostly early: successive steps in ΔBrier(g−f) are −0.0040 (n 10→25), −0.0020 (25→50), −0.0008 (50→100) and −0.0001 (100→200). In this setup the personal vector has learned about as much as it will by about 100 picks; 200 add almost nothing.
3. **Part of the gain is image repetition, not taste (exploratory check below, not part of the verdict).** On average 14.1% of a user's test judgments contain an image that already appeared in their first 200 judgments. Restricting to test judgments with no shared image, the (g−f) gain is −0.0134 at n = 50 and −0.0146 at n = 200 (intervals exclude 0) and the widening slope stays negative, −0.0015 [−0.0022, −0.0008]: about 70% of the gain survives, about 30% does not. That subset is a different, smaller set of test points, so the shrinkage is indicative rather than a clean decomposition, and prompt-level overlap (captions) was not removed.
4. **PickScore off the shelf does not beat our own pooled baseline.** On the 125 users absent from Pick-a-Pic v1, PickScore with pooled Platt scores Brier 0.2113 against (f)'s 0.2066 (Δ +0.0047 [−0.0065, +0.0160]); (g) beats it by 0.020 to 0.030 Brier. That table is secondary and not in the verdict.
5. **Contrast with the GitHub PR benchmark.** There, per-reviewer learning added nothing measurable on top of a pooled calibrator. Here, with a domain of personal taste, rich image-embedding features and users with ≥ 250 judgments, it adds about 0.02 Brier. The two results are consistent with "personalization matters where taste matters", but this is one dataset, one feature set (CLIP ViT-L/14) and heavy users only; it does not show the same for light users or other domains.

## Learning curves (means over users; Brier is primary)

| n past picks | predictor | Brier | ECE | accuracy |
|---:|---|---:|---:|---:|
| 0 | (z) coin flip 0.5 | 0.2500 | 0.1840 | 0.5000 |
|  | (pos) user's own left/right bias | 0.2500 | 0.1840 | 0.5000 |
|  | (f) pooled logistic + Platt | 0.1924 | 0.1882 | 0.7067 |
|  | (g0) pooled, per-user vector forced to 0 | 0.1989 | 0.2042 | 0.6935 |
|  | (g) personal: pooled + per-user vector | 0.1989 | 0.2042 | 0.6935 |
| 10 | (z) coin flip 0.5 | 0.2500 | 0.1840 | 0.5000 |
|  | (pos) user's own left/right bias | 0.2523 | 0.1826 | 0.5944 |
|  | (f) pooled logistic + Platt | 0.1924 | 0.1882 | 0.7067 |
|  | (g0) pooled, per-user vector forced to 0 | 0.1989 | 0.2042 | 0.6935 |
|  | (g) personal: pooled + per-user vector | 0.1772 | 0.1819 | 0.7300 |
| 25 | (z) coin flip 0.5 | 0.2500 | 0.1840 | 0.5000 |
|  | (pos) user's own left/right bias | 0.2359 | 0.1519 | 0.6121 |
|  | (f) pooled logistic + Platt | 0.1924 | 0.1882 | 0.7067 |
|  | (g0) pooled, per-user vector forced to 0 | 0.1989 | 0.2042 | 0.6935 |
|  | (g) personal: pooled + per-user vector | 0.1732 | 0.1769 | 0.7346 |
| 50 | (z) coin flip 0.5 | 0.2500 | 0.1840 | 0.5000 |
|  | (pos) user's own left/right bias | 0.2267 | 0.1325 | 0.6339 |
|  | (f) pooled logistic + Platt | 0.1924 | 0.1882 | 0.7067 |
|  | (g0) pooled, per-user vector forced to 0 | 0.1989 | 0.2042 | 0.6935 |
|  | (g) personal: pooled + per-user vector | 0.1713 | 0.1741 | 0.7345 |
| 100 | (z) coin flip 0.5 | 0.2500 | 0.1840 | 0.5000 |
|  | (pos) user's own left/right bias | 0.2209 | 0.1183 | 0.6484 |
|  | (f) pooled logistic + Platt | 0.1924 | 0.1882 | 0.7067 |
|  | (g0) pooled, per-user vector forced to 0 | 0.1989 | 0.2042 | 0.6935 |
|  | (g) personal: pooled + per-user vector | 0.1705 | 0.1693 | 0.7352 |
| 200 | (z) coin flip 0.5 | 0.2500 | 0.1840 | 0.5000 |
|  | (pos) user's own left/right bias | 0.2181 | 0.1120 | 0.6539 |
|  | (f) pooled logistic + Platt | 0.1924 | 0.1882 | 0.7067 |
|  | (g0) pooled, per-user vector forced to 0 | 0.1989 | 0.2042 | 0.6935 |
|  | (g) personal: pooled + per-user vector | 0.1704 | 0.1703 | 0.7354 |

## Paired differences: (g) − (f): personal vs pooled

Per-user difference, averaged; 95% bootstrap CI over users. Negative = (g) better. Counts are users where (g) is better / worse on Brier.

| n | ΔBrier [95% CI] | ΔECE [95% CI] | Δaccuracy [95% CI] | (g) better / worse |
|---:|---|---|---|---:|
| 0 | 0.00654 [0.00507, 0.00800] | 0.01594 [0.01276, 0.01920] | -0.01321 [-0.01862, -0.00783] | 246 / 408 |
| 10 | -0.01514 [-0.01783, -0.01259] | -0.00636 [-0.01095, -0.00182] | 0.02330 [0.01657, 0.03031] | 453 / 201 |
| 25 | -0.01916 [-0.02229, -0.01613] | -0.01132 [-0.01656, -0.00631] | 0.02795 [0.02070, 0.03544] | 459 / 195 |
| 50 | -0.02111 [-0.02438, -0.01787] | -0.01413 [-0.01954, -0.00889] | 0.02780 [0.02018, 0.03563] | 472 / 182 |
| 100 | -0.02190 [-0.02542, -0.01847] | -0.01893 [-0.02436, -0.01347] | 0.02850 [0.02040, 0.03664] | 476 / 178 |
| 200 | -0.02198 [-0.02578, -0.01829] | -0.01790 [-0.02372, -0.01214] | 0.02878 [0.02031, 0.03734] | 467 / 187 |

## Paired differences: (g) − (g0): the per-user vector alone

Per-user difference, averaged; 95% bootstrap CI over users. Negative = (g) better. Counts are users where (g) is better / worse on Brier.

| n | ΔBrier [95% CI] | ΔECE [95% CI] | Δaccuracy [95% CI] | (g) better / worse |
|---:|---|---|---|---:|
| 0 | 0.00000 [0.00000, 0.00000] | 0.00000 [0.00000, 0.00000] | 0.00000 [0.00000, 0.00000] | 0 / 0 |
| 10 | -0.02168 [-0.02471, -0.01889] | -0.02230 [-0.02704, -0.01787] | 0.03651 [0.02972, 0.04385] | 514 / 140 |
| 25 | -0.02570 [-0.02919, -0.02238] | -0.02726 [-0.03273, -0.02207] | 0.04116 [0.03339, 0.04951] | 509 / 145 |
| 50 | -0.02765 [-0.03131, -0.02417] | -0.03008 [-0.03584, -0.02469] | 0.04101 [0.03260, 0.04966] | 501 / 153 |
| 100 | -0.02844 [-0.03234, -0.02481] | -0.03487 [-0.04063, -0.02936] | 0.04171 [0.03287, 0.05101] | 493 / 161 |
| 200 | -0.02852 [-0.03269, -0.02453] | -0.03385 [-0.04010, -0.02785] | 0.04199 [0.03272, 0.05144] | 485 / 169 |

## Widening test

Per-user OLS slope of ΔBrier on log2(n) over n ∈ {10, 25, 50, 100, 200}; mean slope per doubling of n with 95% bootstrap CI. Negative = the personal advantage grows with n.

| comparison | mean slope per doubling [95% CI] |
|---|---|
| (g) − (g0) (verdict) | -0.00158 [-0.00214, -0.00100] |
| (g) − (f) (descriptive) | -0.00158 [-0.00214, -0.00100] |

## (pks) PickScore off the shelf (secondary; not part of the verdict)

PickScore (`yuvalkirstain/PickScore_v1`) was trained on Pick-a-Pic v1, so it is evaluated only on the **125 selected users absent from v1 entirely** (PREREG §6; conditions (i)–(iii) hold: ≥ 40 users; the precomputed PickScore features join by `ranking_id` and match locally computed PickScore features (cosine 1.00000 on 60 judgments, `pks_check.py`); the logit scale `exp(4.59375)` = 98.864 was read from the model file). (pks) = `σ(a_p · (PS0 − PS1) + b_p)` with `(a_p, b_p)` fit by Platt on the same calibration users as (f). It uses no per-user information, so it is the same at every n. The other predictors are shown on the **same users**.

| n past picks | predictor | Brier | ECE | accuracy |
|---:|---|---:|---:|---:|
| 0 | (z) coin flip 0.5 | 0.2500 | 0.1712 | 0.5000 |
|  | (pos) user's own left/right bias | 0.2500 | 0.1712 | 0.5000 |
|  | (f) pooled logistic + Platt | 0.2066 | 0.1963 | 0.6725 |
|  | (g0) pooled, per-user vector forced to 0 | 0.2114 | 0.2102 | 0.6614 |
|  | (g) personal: pooled + per-user vector | 0.2114 | 0.2102 | 0.6614 |
|  | (pks) PickScore + pooled Platt | 0.2113 | 0.2048 | 0.6750 |
| 10 | (z) coin flip 0.5 | 0.2500 | 0.1712 | 0.5000 |
|  | (pos) user's own left/right bias | 0.2554 | 0.1755 | 0.5790 |
|  | (f) pooled logistic + Platt | 0.2066 | 0.1963 | 0.6725 |
|  | (g0) pooled, per-user vector forced to 0 | 0.2114 | 0.2102 | 0.6614 |
|  | (g) personal: pooled + per-user vector | 0.1918 | 0.1882 | 0.6955 |
|  | (pks) PickScore + pooled Platt | 0.2113 | 0.2048 | 0.6750 |
| 25 | (z) coin flip 0.5 | 0.2500 | 0.1712 | 0.5000 |
|  | (pos) user's own left/right bias | 0.2396 | 0.1461 | 0.5912 |
|  | (f) pooled logistic + Platt | 0.2066 | 0.1963 | 0.6725 |
|  | (g0) pooled, per-user vector forced to 0 | 0.2114 | 0.2102 | 0.6614 |
|  | (g) personal: pooled + per-user vector | 0.1868 | 0.1807 | 0.7011 |
|  | (pks) PickScore + pooled Platt | 0.2113 | 0.2048 | 0.6750 |
| 50 | (z) coin flip 0.5 | 0.2500 | 0.1712 | 0.5000 |
|  | (pos) user's own left/right bias | 0.2323 | 0.1300 | 0.6168 |
|  | (f) pooled logistic + Platt | 0.2066 | 0.1963 | 0.6725 |
|  | (g0) pooled, per-user vector forced to 0 | 0.2114 | 0.2102 | 0.6614 |
|  | (g) personal: pooled + per-user vector | 0.1847 | 0.1763 | 0.7000 |
|  | (pks) PickScore + pooled Platt | 0.2113 | 0.2048 | 0.6750 |
| 100 | (z) coin flip 0.5 | 0.2500 | 0.1712 | 0.5000 |
|  | (pos) user's own left/right bias | 0.2262 | 0.1170 | 0.6379 |
|  | (f) pooled logistic + Platt | 0.2066 | 0.1963 | 0.6725 |
|  | (g0) pooled, per-user vector forced to 0 | 0.2114 | 0.2102 | 0.6614 |
|  | (g) personal: pooled + per-user vector | 0.1836 | 0.1706 | 0.7026 |
|  | (pks) PickScore + pooled Platt | 0.2113 | 0.2048 | 0.6750 |
| 200 | (z) coin flip 0.5 | 0.2500 | 0.1712 | 0.5000 |
|  | (pos) user's own left/right bias | 0.2256 | 0.1174 | 0.6285 |
|  | (f) pooled logistic + Platt | 0.2066 | 0.1963 | 0.6725 |
|  | (g0) pooled, per-user vector forced to 0 | 0.2114 | 0.2102 | 0.6614 |
|  | (g) personal: pooled + per-user vector | 0.1811 | 0.1720 | 0.7122 |
|  | (pks) PickScore + pooled Platt | 0.2113 | 0.2048 | 0.6750 |

Paired differences on this subset (per-user difference, averaged; 95% bootstrap CI over these users; negative = first is better):

| n | ΔBrier (pks − f) | ΔBrier (g − f) | ΔBrier (g − pks) |
|---:|---|---|---|
| 0 | 0.00472 [-0.00654, 0.01599] | 0.00480 [0.00121, 0.00836] | 0.00008 [-0.01126, 0.01178] |
| 10 | 0.00472 [-0.00654, 0.01599] | -0.01487 [-0.01976, -0.01004] | -0.01959 [-0.03165, -0.00751] |
| 25 | 0.00472 [-0.00654, 0.01599] | -0.01979 [-0.02528, -0.01418] | -0.02451 [-0.03676, -0.01204] |
| 50 | 0.00472 [-0.00654, 0.01599] | -0.02190 [-0.02782, -0.01596] | -0.02662 [-0.03895, -0.01417] |
| 100 | 0.00472 [-0.00654, 0.01599] | -0.02301 [-0.02965, -0.01627] | -0.02773 [-0.04047, -0.01465] |
| 200 | 0.00472 [-0.00654, 0.01599] | -0.02556 [-0.03278, -0.01844] | -0.03028 [-0.04270, -0.01767] |

## Exploratory robustness check: is the personal gain image memorisation? (post-hoc, not pre-registered, not in the verdict)

The same image often appears in several of one user's judgments. On average **14.1%** of a user's test judgments (201–250) contain an image that already appeared in their first 200 judgments. This check keeps only test judgments with **no image shared with the user's first 200 judgments** (the same clean subset at every n) and recomputes the paired Brier differences, for the 638 users with at least 10 such judgments. It does not use captions, so prompt-level overlap (a related prompt, not the same image) is not removed.

| n | ΔBrier (g − f), clean subset [95% CI] | ΔBrier (g − f), same users, all 50 test judgments | ΔBrier (g − g0), clean subset [95% CI] | Δaccuracy (g − f), clean subset |
|---:|---|---|---|---|
| 0 | 0.00362 [0.00222, 0.00502] | 0.00566 [0.00422, 0.00707] | 0.00000 [0.00000, 0.00000] | -0.00780 [-0.01317, -0.00245] |
| 10 | -0.00809 [-0.01051, -0.00573] | -0.01346 [-0.01580, -0.01118] | -0.01170 [-0.01382, -0.00966] | 0.01226 [0.00531, 0.01930] |
| 25 | -0.01137 [-0.01434, -0.00850] | -0.01706 [-0.01981, -0.01433] | -0.01499 [-0.01773, -0.01234] | 0.01654 [0.00891, 0.02443] |
| 50 | -0.01336 [-0.01656, -0.01013] | -0.01902 [-0.02198, -0.01607] | -0.01698 [-0.02008, -0.01395] | 0.01668 [0.00839, 0.02500] |
| 100 | -0.01429 [-0.01783, -0.01075] | -0.01983 [-0.02305, -0.01662] | -0.01790 [-0.02130, -0.01453] | 0.01775 [0.00896, 0.02649] |
| 200 | -0.01457 [-0.01846, -0.01071] | -0.01994 [-0.02341, -0.01645] | -0.01818 [-0.02199, -0.01436] | 0.01864 [0.00966, 0.02779] |

Widening slope of ΔBrier(g − f) on log2(n), clean subset: -0.00152 [-0.00219, -0.00084] per doubling of n.

## Compute

No API calls. Wall-clock: **7.9 min** for the modelling stage (this file's `run.py`), plus data preparation 5.9 min (download and join of the precomputed CLIP embeddings), plus 9.1 min for the PickScore score differences. Per stage (summed over folds, seconds): load 0, choose_C 222, fit_pooled 163, platt 22, empirical_bayes 62, evaluate 7.
Hardware: Apple M5 Pro, ~25.8 GB RAM; modelling ran on CPU (NumPy 2.3.5, SciPy 1.16.3, scikit-learn 1.8.0, Python 3.14.7).

## Data and reproducibility

* Source: mirror `liuhuohuo2/pick-a-pic-v2`, revision `f602d48e244a68f04e9bcb6ca2a9ed5bcb578576`, 674 shards (the official repo is inaccessible).
* Metadata file: 1,001,352 rows; file SHA-256 `f7561d1cc053a2ff6679c3e958fd6b41d518787d7cfe8501062062f4d790a4d4`; content digest `f56474d4735e660700b972ab6fce53a6c8143ab823cb793491bcfdeea93f8cc8`; shard-list SHA-256 `ac30a67f4348221e4fda1a9edac6a7aa971e0704c83db09d2f62ca5b6a4fe837`.
* Embeddings: `aniketr/pickapic-embeds` revision `5b38c5808fac0bc9641ba13121ca8a6313bb81c0`, `pickapic_v2-clip-l14.zip` (SHA-256 `a12acc89684f62967ab9848d3f33e9066f1c61961815aed82f1a877f79c945b4`); verified equal to locally computed OpenAI CLIP ViT-L/14 embeddings (cosine 1.00000 on 100 pairs).
* Joined feature table: 888,133 non-tie judgments from 5,871 users (100.00% of the 888,133 non-tie metadata rows had embeddings). Selected users: 654 (metadata-eligible 654; lost to missing embeddings 0).
* Seeds: folds 20261110, calibration users 1000+fold, CV subsample 2000+fold, bootstrap 1. Analysis code commit: `bdf040fcfddd8287570a57ffe77969d3fb1f254d`.

## Fold diagnostics

| fold | held-out users | calibration users | chosen C | pooled iters | a_f | b_f | a_g | b_g | τ² | EB non-converged | personal-fit non-converged |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 0 | 66 | 208 | 0.0003 | 47 | 1.006 | 0.019 | 1.050 | -0.313 | 0.003 | 0 | 0 |
| 1 | 66 | 208 | 0.0003 | 44 | 1.057 | -0.011 | 1.081 | -0.340 | 0.003 | 0 | 0 |
| 2 | 66 | 208 | 0.0003 | 44 | 1.043 | -0.065 | 1.077 | -0.394 | 0.003 | 0 | 0 |
| 3 | 66 | 208 | 0.0003 | 42 | 0.926 | 0.021 | 0.983 | -0.313 | 0.003 | 0 | 0 |
| 4 | 65 | 209 | 0.0003 | 47 | 1.000 | -0.069 | 1.026 | -0.382 | 0.003 | 0 | 0 |
| 5 | 65 | 209 | 0.0003 | 46 | 1.035 | -0.053 | 1.077 | -0.360 | 0.003 | 0 | 0 |
| 6 | 65 | 209 | 0.0003 | 43 | 1.069 | -0.096 | 1.065 | -0.379 | 0.003 | 0 | 0 |
| 7 | 65 | 209 | 0.0003 | 44 | 0.994 | -0.029 | 1.022 | -0.342 | 0.003 | 0 | 0 |
| 8 | 65 | 209 | 0.0003 | 38 | 1.126 | -0.082 | 1.119 | -0.394 | 0.003 | 0 | 0 |
| 9 | 65 | 209 | 0.0003 | 39 | 1.086 | -0.096 | 1.088 | -0.386 | 0.003 | 0 | 0 |

τ² grid [0.0001, 0.0003, 0.001, 0.003, 0.01, 0.03, 0.1]; folds whose chosen τ² sits on the grid boundary: none.
C grid [0.0003, 0.003, 0.03, 0.3]; folds whose chosen C sits on the grid boundary: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] (a boundary choice means the pre-registered grid did not bracket the optimum; the grid was not changed).

## Deviations and clarifications

The registered deviations from the brief are in `data/bench2/PREREG.md` §10 (mirror instead of the official repo; eligibility ≥ 250 non-tie judgments; precomputed and verified embeddings; user-exclusion leakage handling with PickScore restricted to v1-absent users; (g0) defined with the hierarchical fit; "n ≥ 50" operationalised as n ∈ {50, 100, 200}; 50-judgment test window). Additionally, during execution:

* **Clarification of an unspecified detail:** the L2 strength `C` chosen by cross-validation on the 150,000-row subsample was used unchanged for the final fit on all training rows (the literal reading of PREREG §5; no rescaling for the larger sample).
* **The registered grid did not bracket the optimum for C:** the lowest value (0.0003) was chosen in all 10 folds (see fold diagnostics). The grid was not changed after the fact; a smaller C might fit (f) slightly better, which would make the pooled baseline stronger and the personal gain slightly smaller.
* **`run.py` ran three times; the numbers reported are one computation.** The first launch was stopped after two folds because the machine was memory-starved (swap ~99% used, process paging): I then changed only memory handling (embeddings memory-mapped, rows gathered in chunks, features in float32). No model, grid, seed or statistic changed. I saw that first launch's per-fold fitting diagnostics for folds 0 and 1 (chosen C, τ², Platt parameters) but computed no per-user results or verdict statistics from it. The second launch produced the registered results; the third added an output-only file of per-judgment test predictions (for the exploratory robustness check) and reproduced the second **bit for bit** (58,860 per-user metric cells, maximum difference 0.0; identical fold diagnostics). This report uses the third run's file. Modelling wall-clock was 954 s for the second launch (under memory pressure) and 476 s for the third; the Compute section reports the third.
* **Post-hoc analysis, flagged as such:** the image-overlap robustness section was added after seeing that the verdict passed and is not part of the pre-registered analysis or verdict.
* **(pks)** ran on the 125 users absent from v1 because all three registered conditions held (≥ 40 users; the PickScore features join by `ranking_id` and match locally computed PickScore features, cosine 1.00000 on 60 judgments; the logit scale was read from the model file).
