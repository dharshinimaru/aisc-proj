# Phase 1 Track A — final benchmark report

*Personify's calibration vs a frontier LLM on 213 GitHub reviewers (Haiku 5.5, pinned snapshot b3283405df). Final state of the work: decisions first, then the full generated report.*

## Outcome

Three verdicts (full rules, CIs and per-level numbers below):

| # | Verdict | Result |
|---|---|---|
| 1 | **Calibrated beats raw**: does Personify (d) beat the frontier LLM given the same history (a)? | **PASS.** ΔBrier −0.0065 at n=25 and −0.0094 at n=50, both CIs exclude 0. |
| 2 | **Personal beats pooled**: does per-user learning (d) beat pooled-only calibration (f), and does the gap widen with n? | **FAIL.** No level shows (d) better than (f); ΔBrier −0.0011 at n=50, +0.0013 at n=200, all CIs span 0; no widening (slope −0.0003 per doubling, CI spans 0). |
| 3 | **Personal intercept beats pooled logistic**: does (g)'s per-reviewer intercept help, (g) vs (g0)? *(exploratory)* | **FAIL.** ΔBrier −0.0000 (n=50), +0.0001 (n=100), −0.0003 (n=200), all CIs span 0; slope −0.0000 per doubling. |

**What this says.** Calibration is where the measurable value is: a recalibrated Haiku is 0.009–0.015 Brier better than raw Haiku (0.015 at n=0, 0.009 at n=50), and the gain is already there with zero outcomes from the person. Learning one person on top of a good pooled calibrator did not add measurable value on this benchmark, at any n up to 200, in either of the two per-user designs tried (per-user isotonic correction and per-reviewer logistic intercept). "A calibrated LLM beats a raw LLM" is established; "learning a person makes it better over time" is not.

## Production decision

The pooled logistic map, `σ(a·logit(p) + b)` (benchmark predictor (g0)), is now the production calibrator. It is the default inner calibrator of Track B's `PersistentCalibrator`: `HierarchicalCalibrator({ prior: "logistic" })`.

- **Why this map:** against the previous pooled isotonic prior (f), (g0) has ΔBrier −0.0015 at n=0 and about −0.0005 to −0.0006 at n=10/25/50 (CIs upper bounds ≤ 0), −0.0011 [−0.0026, 0.0000] at n=100 and −0.0001 at n=200 (not significant). The gain is real but small, a few parts in ten thousand of Brier. Against raw Haiku the map is worth 0.009–0.015 Brier (0.1445 → 0.1292 at n=0, 0.0998 → 0.0909 at n=50).
- **Verified on real data:** `npm run bench:verify-calibrator` replays the 213 reviewers' cached scores through the production class, leave-one-reviewer-out, with 0 API calls, and reproduces (g0) exactly (max per-reviewer Brier difference 0).
- **The per-user correction is a fallback, not a layer.** I first built production as "pooled logistic + the existing per-user correction", and measured it: it was *worse* than the pooled map alone (0.1049 vs 0.1042 at n=25, 0.0929 vs 0.0909 at n=50). So the per-user correction now applies only while a pool has no fitted map (fewer than 3 users or 30 outcomes). Phase 1 is founder-only, so there it is always on and the founder still gets calibration that updates within one call; once a real pool exists, the pooled map is used as is. `userCorrection: "always"` restores the layered behaviour.
- **Spec impact (DoD item 2):** "per-user calibration updates within seconds of an outcome" now holds only while the pool is below its minimums. Above that the pooled map refits every 25 outcomes, so the model still learns from every outcome, at pool level. Per-user ECE/Brier are still reported.
- **Cross-track change:** the swap is a few lines in Track B's `src/api/persistentCalibrator.ts` and a comment in `factory.ts`, plus one regex in `test/api/calibration.test.ts` (the calibration version label `hier-v1` → `hier-v2`, because the calibration changed). Every behavioural assertion in Track B's tests passes unchanged.
- **Not validated:** the map was fit and tested on GitHub PR review decisions. Whether the same (a, b) transfers to coding-agent decisions is unmeasured; each (domain, question type) fits its own map from its own outcomes, and a pool needs ≥ 3 users to leave the identity. `exportPooled`/`importPooled` exist so a persistence layer can carry the fitted map across cold starts; wiring that is Track B/C work.

## Limits and what was not done

- **No out-of-sample confirmation.** (g) was found after (d)'s result was known, so its results are exploratory. I built a frozen-design out-of-sample test (`npm run bench:oos`, `src/bench/github/oos.ts`, 20 new disjoint repos, 15,342 PRs from 8 of them collected before it was stopped) and did not run it: verdict 3 already answers the personal question, so it was skipped by decision. The code is tested and unused.
- **n=200 is partial.** The $15 run that produced n=200 could complete it for 34 of the 52 bar-(a) reviewers. This file was regenerated from the on-disk response cache at $0, which is why the banner below says the budget was exhausted: it refers to that earlier run, not this regeneration. n=100 has all 52.
- **n=200 vs n=100:** with the context cap raised to 200 the two levels differ (they were identical at cap 100), but the n=200 panel is small, so its confidence intervals are wide.
- **One model, one domain.** Haiku 5.5 only; GitHub PR review verdicts only. A stronger model might make verified lessons (the other personal lever, which was no better than raw in (d′)) useful.
- **Effect scale.** Brier differences are mostly 0.0005–0.01 with a few not-approved events per reviewer's test window; the gates compare paired differences across reviewers with bootstrap CIs.
- **Cost estimates.** The dry-run estimator undercounted by 1.54× on a real run (it predicted $14.16 and the run truncated at $15 after 69% of the planned calls); it is now calibrated to 2.3 characters per token.

## Reproducing

`npm run bench:collect` (data), `npm run bench:stats` (counts per bar), `npm run bench:github -- --max-cost <usd> --min-reviews 50 --min-minority 5 --load-cap 3000 --context-cap 200` (this report; `--dry-run` prices it first against the response cache), `npm run bench:verify-calibrator` (production calibrator vs the benchmark).

---

Generated 2026-11-10T04:38:44.109Z. Model: `claude-haiku-5-5` for (a), (d) and (f). Data: first 3000 PRs per repo (pinned snapshot b3283405df). Reviewers evaluated: 213 of 213 eligible (bars over this data: (a) ≥230 reviews & ≥10 not-approved: 52; (b) ≥100 & ≥10: 104; (c) ≥50 & ≥5: 213). Spend: $0 of $0 (0 fresh calls, 100560 cached).

> **Truncated:** benchmark budget exhausted: $0.0000 of $0.00. All primary checkpoints completed; the extended (n ≥ 100) checkpoints are partial.

## Verdict: Calibrated beats raw — **PASS**

*Calibrated beats raw: does Personify (d) beat the frontier LLM given the same history (a)?*

PASS — n=25: pass (213 reviewers); n=50: pass (167 reviewers)

- n=25: **pass** — ΔBrier -0.0065 [-0.0102, -0.0029], ΔECE -0.0303 [-0.0402, -0.0199], (d) better on Brier for 138/213
- n=50: **pass** — ΔBrier -0.0094 [-0.0125, -0.0060], ΔECE -0.0416 [-0.0512, -0.0319], (d) better on Brier for 119/167

Rule: At n ∈ {25, 50}: mean ΔBrier(d − a) < 0 with 95% bootstrap CI upper bound < 0; ≥ 50 reviewers per level. ΔECE is reported but not gated. Any level with mean ΔBrier ≥ 0 → FAIL; all passing → PASS; else INCONCLUSIVE.

## Verdict: Personal beats pooled — **FAIL**

*Personal beats pooled: does per-user learning (d) beat pooled-only calibration (f), and does the gap widen with n?*

FAIL — n=50: inconclusive (167 reviewers); n=100: inconclusive (52 reviewers); n=200: inconclusive (34 reviewers)

- n=50: **inconclusive** — ΔBrier -0.0011 [-0.0040, 0.0024], ΔECE -0.0059 [-0.0125, 0.0006], (d) better on Brier for 100/167
- n=100: **inconclusive** — ΔBrier -0.0007 [-0.0062, 0.0046], ΔECE -0.0033 [-0.0138, 0.0069], (d) better on Brier for 30/52
- n=200: **inconclusive** — ΔBrier 0.0013 [-0.0049, 0.0075], ΔECE -0.0011 [-0.0165, 0.0140], (d) better on Brier for 16/34
- widens: not shown — balanced panel of 34 reviewers over n = 10/25/50/100/200: ΔBrier(d − f) by n 10: 0.0037, 25: -0.0032, 50: -0.0017, 100: -0.0006, 200: 0.0013; slope per doubling of n -0.0003 [-0.0024, 0.0017]

Rule: Beats: at each n ∈ {50, 100, 200} with ≥ 25 reviewers, mean ΔBrier(d − f) < 0 with 95% CI upper bound < 0. Widens: on the largest balanced panel with ≥ 25 reviewers, the mean per-reviewer slope of ΔBrier on log2(n) (levels ≥ 10) is < 0 with CI upper bound < 0. PASS = both; FAIL = no evaluated level shows (d) better than (f); else INCONCLUSIVE.

## Verdict: Personal intercept beats pooled logistic, (g) vs (g0) (exploratory) — **FAIL**

*Does the per-reviewer intercept itself help: (g) vs (g0), the same logistic map with the intercept forced to 0, and does the gap widen with n?*

FAIL — n=50: inconclusive (167 reviewers); n=100: inconclusive (52 reviewers); n=200: inconclusive (34 reviewers)

- n=50: **inconclusive** — ΔBrier -0.0000 [-0.0004, 0.0005], ΔECE 0.0001 [-0.0024, 0.0033], (g) better on Brier for 89/167
- n=100: **inconclusive** — ΔBrier 0.0001 [-0.0006, 0.0008], ΔECE -0.0003 [-0.0055, 0.0052], (g) better on Brier for 30/52
- n=200: **inconclusive** — ΔBrier -0.0003 [-0.0013, 0.0008], ΔECE -0.0082 [-0.0150, -0.0021], (g) better on Brier for 22/34
- widens: not shown — balanced panel of 34 reviewers over n = 10/25/50/100/200: ΔBrier(g − g0) by n 10: -0.0001, 25: -0.0007, 50: -0.0002, 100: -0.0004, 200: -0.0003; slope per doubling of n -0.0000 [-0.0003, 0.0003]

Rule: Beats: at each n ∈ {50, 100, 200} with ≥ 25 reviewers, mean ΔBrier(g − g0) < 0 with 95% CI upper bound < 0. Widens: on the largest balanced panel with ≥ 25 reviewers, the mean per-reviewer slope of ΔBrier on log2(n) (levels ≥ 10) is < 0 with CI upper bound < 0. PASS = both; FAIL = no evaluated level shows (g) better than (g0); else INCONCLUSIVE.

## Learning curves

The primary metric is per-user **Brier** (a proper scoring rule; lower is better), computed per reviewer on the test window and then averaged. ECE (10 equal-width bins) is secondary: a constant predictor can score a low ECE without knowing anything about the next review. Accuracy is secondary too: with mostly approvals, always-approve already scores high accuracy.

| n past | reviewers | approve rate | predictor | Brier (primary) | ECE | cost / decision | latency ms | accuracy (secondary) |
|---:|---:|---:|---|---:|---:|---:|---:|---:|
| 0 | 213 | 0.84 | (z) always-approve (p = 1) | 0.158 | 0.158 | $0 | 0 | 0.842 |
|  |  |  | (c) per-repo base rate | 0.126 | 0.109 | $0 | 0 | 0.838 |
|  |  |  | (e) reviewer's own approve rate, last n reviews | 0.250 | 0.356 | $0 | 0 | 0.842 |
|  |  |  | (a) frontier LLM + history | 0.145 | 0.212 | $0.00005 | 773 | 0.842 |
|  |  |  | (f) frontier LLM + pooled calibration only | 0.131 | 0.175 | $0.00005 | 773 | 0.842 |
|  |  |  | (g0) logistic, pooled a, b only (intercept forced to 0) | 0.129 | 0.171 | $0.00005 | 773 | 0.842 |
|  |  |  | (g) hierarchical logistic: pooled a, b + partially pooled per-reviewer intercept | 0.129 | 0.171 | $0.00005 | 773 | 0.842 |
|  |  |  | (d′) engine + verified state, uncalibrated | 0.145 | 0.212 | $0.00005 | 773 | 0.842 |
|  |  |  | (d) Personify: engine + state + pooled prior + per-user calibration | 0.130 | 0.175 | $0.00005 | 773 | 0.847 |
| 10 | 213 | 0.84 | (z) always-approve (p = 1) | 0.158 | 0.158 | $0 | 0 | 0.842 |
|  |  |  | (c) per-repo base rate | 0.126 | 0.109 | $0 | 0 | 0.838 |
|  |  |  | (e) reviewer's own approve rate, last n reviews | 0.123 | 0.106 | $0 | 0 | 0.849 |
|  |  |  | (a) frontier LLM + history | 0.113 | 0.149 | $0.00019 | 794 | 0.866 |
|  |  |  | (f) frontier LLM + pooled calibration only | 0.105 | 0.116 | $0.00019 | 794 | 0.866 |
|  |  |  | (g0) logistic, pooled a, b only (intercept forced to 0) | 0.104 | 0.112 | $0.00019 | 794 | 0.866 |
|  |  |  | (g) hierarchical logistic: pooled a, b + partially pooled per-reviewer intercept | 0.104 | 0.113 | $0.00019 | 794 | 0.866 |
|  |  |  | (d′) engine + verified state, uncalibrated | 0.121 | 0.163 | $0.00020 | 812 | 0.844 |
|  |  |  | (d) Personify: engine + state + pooled prior + per-user calibration | 0.111 | 0.119 | $0.00020 | 812 | 0.852 |
| 25 | 213 | 0.84 | (z) always-approve (p = 1) | 0.158 | 0.158 | $0 | 0 | 0.842 |
|  |  |  | (c) per-repo base rate | 0.126 | 0.109 | $0 | 0 | 0.838 |
|  |  |  | (e) reviewer's own approve rate, last n reviews | 0.121 | 0.097 | $0 | 0 | 0.843 |
|  |  |  | (a) frontier LLM + history | 0.113 | 0.144 | $0.00040 | 803 | 0.862 |
|  |  |  | (f) frontier LLM + pooled calibration only | 0.105 | 0.109 | $0.00040 | 803 | 0.862 |
|  |  |  | (g0) logistic, pooled a, b only (intercept forced to 0) | 0.104 | 0.109 | $0.00040 | 803 | 0.862 |
|  |  |  | (g) hierarchical logistic: pooled a, b + partially pooled per-reviewer intercept | 0.104 | 0.110 | $0.00040 | 803 | 0.862 |
|  |  |  | (d′) engine + verified state, uncalibrated | 0.116 | 0.157 | $0.00041 | 825 | 0.850 |
|  |  |  | (d) Personify: engine + state + pooled prior + per-user calibration | 0.106 | 0.114 | $0.00041 | 825 | 0.859 |
| 50 | 167 | 0.87 | (z) always-approve (p = 1) | 0.126 | 0.126 | $0 | 0 | 0.874 |
|  |  |  | (c) per-repo base rate | 0.108 | 0.102 | $0 | 0 | 0.863 |
|  |  |  | (e) reviewer's own approve rate, last n reviews | 0.104 | 0.085 | $0 | 0 | 0.871 |
|  |  |  | (a) frontier LLM + history | 0.100 | 0.136 | $0.00074 | 966 | 0.882 |
|  |  |  | (f) frontier LLM + pooled calibration only | 0.091 | 0.100 | $0.00074 | 966 | 0.882 |
|  |  |  | (g0) logistic, pooled a, b only (intercept forced to 0) | 0.091 | 0.098 | $0.00074 | 966 | 0.882 |
|  |  |  | (g) hierarchical logistic: pooled a, b + partially pooled per-reviewer intercept | 0.091 | 0.099 | $0.00074 | 966 | 0.882 |
|  |  |  | (d′) engine + verified state, uncalibrated | 0.100 | 0.144 | $0.00075 | 834 | 0.876 |
|  |  |  | (d) Personify: engine + state + pooled prior + per-user calibration | 0.090 | 0.094 | $0.00075 | 834 | 0.876 |

## (d) vs (f) pooled-only calibration, paired by reviewer

Per-reviewer difference (left minus right), averaged; 95% percentile-bootstrap CI over reviewers. Negative = the left predictor is better.

| n past | reviewers | ΔBrier (left−right) [95% CI] | ΔECE (left−right) [95% CI] | left better / right better on Brier |
|---:|---:|---|---|---:|
| 0 | 213 | -0.0007 [-0.0018, 0.0004] | 0.0001 [-0.0022, 0.0023] | 101 / 112 |
| 10 | 213 | 0.0059 [0.0028, 0.0089] | 0.0038 [-0.0034, 0.0115] | 100 / 113 |
| 25 | 213 | 0.0017 [-0.0017, 0.0053] | 0.0046 [-0.0026, 0.0118] | 113 / 100 |
| 50 | 167 | -0.0011 [-0.0040, 0.0024] | -0.0059 [-0.0125, 0.0006] | 100 / 67 |

## (g) hierarchical logistic vs (f) pooled-only calibration, paired by reviewer

Per-reviewer difference (left minus right), averaged; 95% percentile-bootstrap CI over reviewers. Negative = the left predictor is better.

| n past | reviewers | ΔBrier (left−right) [95% CI] | ΔECE (left−right) [95% CI] | left better / right better on Brier |
|---:|---:|---|---|---:|
| 0 | 213 | -0.0015 [-0.0020, -0.0010] | -0.0035 [-0.0050, -0.0021] | 144 / 69 |
| 10 | 213 | -0.0007 [-0.0011, -0.0002] | -0.0026 [-0.0051, 0.0001] | 121 / 92 |
| 25 | 213 | -0.0007 [-0.0012, -0.0003] | 0.0001 [-0.0022, 0.0026] | 117 / 96 |
| 50 | 167 | -0.0006 [-0.0011, -0.0001] | -0.0015 [-0.0038, 0.0008] | 99 / 68 |

## (g0) pooled logistic map vs (f) pooled isotonic map: which pooled map is better, paired by reviewer

Per-reviewer difference (left minus right), averaged; 95% percentile-bootstrap CI over reviewers. Negative = the left predictor is better.

| n past | reviewers | ΔBrier (left−right) [95% CI] | ΔECE (left−right) [95% CI] | left better / right better on Brier |
|---:|---:|---|---|---:|
| 0 | 213 | -0.0015 [-0.0020, -0.0010] | -0.0035 [-0.0050, -0.0021] | 144 / 69 |
| 10 | 213 | -0.0006 [-0.0011, -0.0001] | -0.0039 [-0.0067, -0.0013] | 112 / 101 |
| 25 | 213 | -0.0005 [-0.0010, -0.0000] | -0.0001 [-0.0025, 0.0024] | 118 / 95 |
| 50 | 167 | -0.0006 [-0.0010, -0.0001] | -0.0016 [-0.0045, 0.0008] | 88 / 79 |

## (g) vs (g0): the per-reviewer intercept alone, paired by reviewer

Per-reviewer difference (left minus right), averaged; 95% percentile-bootstrap CI over reviewers. Negative = the left predictor is better.

| n past | reviewers | ΔBrier (left−right) [95% CI] | ΔECE (left−right) [95% CI] | left better / right better on Brier |
|---:|---:|---|---|---:|
| 0 | 213 | 0.0000 [0.0000, 0.0000] | 0.0000 [0.0000, 0.0000] | 0 / 0 |
| 10 | 213 | -0.0001 [-0.0003, 0.0001] | 0.0013 [-0.0009, 0.0039] | 111 / 102 |
| 25 | 213 | -0.0002 [-0.0005, 0.0001] | 0.0002 [-0.0019, 0.0025] | 122 / 91 |
| 50 | 167 | -0.0000 [-0.0004, 0.0005] | 0.0001 [-0.0024, 0.0033] | 89 / 78 |

## (d) vs (g) hierarchical logistic, paired by reviewer

Per-reviewer difference (left minus right), averaged; 95% percentile-bootstrap CI over reviewers. Negative = the left predictor is better.

| n past | reviewers | ΔBrier (left−right) [95% CI] | ΔECE (left−right) [95% CI] | left better / right better on Brier |
|---:|---:|---|---|---:|
| 0 | 213 | 0.0008 [-0.0003, 0.0018] | 0.0036 [0.0010, 0.0061] | 83 / 130 |
| 10 | 213 | 0.0065 [0.0035, 0.0096] | 0.0064 [-0.0008, 0.0141] | 100 / 113 |
| 25 | 213 | 0.0025 [-0.0009, 0.0059] | 0.0045 [-0.0024, 0.0115] | 105 / 108 |
| 50 | 167 | -0.0005 [-0.0034, 0.0028] | -0.0045 [-0.0110, 0.0016] | 92 / 75 |

## (d) vs (e) reviewer's own approve rate, paired by reviewer

Per-reviewer difference (left minus right), averaged; 95% percentile-bootstrap CI over reviewers. Negative = the left predictor is better.

| n past | reviewers | ΔBrier (left−right) [95% CI] | ΔECE (left−right) [95% CI] | left better / right better on Brier |
|---:|---:|---|---|---:|
| 0 | 213 | -0.1200 [-0.1313, -0.1081] | -0.1817 [-0.2031, -0.1598] | 199 / 14 |
| 10 | 213 | -0.0127 [-0.0172, -0.0086] | 0.0138 [0.0028, 0.0250] | 158 / 55 |
| 25 | 213 | -0.0143 [-0.0190, -0.0095] | 0.0174 [0.0078, 0.0273] | 152 / 61 |
| 50 | 167 | -0.0132 [-0.0182, -0.0081] | 0.0086 [0.0000, 0.0171] | 122 / 45 |

## (d) vs (a) raw frontier LLM, paired by reviewer

Per-reviewer difference (left minus right), averaged; 95% percentile-bootstrap CI over reviewers. Negative = the left predictor is better.

| n past | reviewers | ΔBrier (left−right) [95% CI] | ΔECE (left−right) [95% CI] | left better / right better on Brier |
|---:|---:|---|---|---:|
| 0 | 213 | -0.0145 [-0.0179, -0.0109] | -0.0372 [-0.0440, -0.0299] | 170 / 43 |
| 10 | 213 | -0.0025 [-0.0057, 0.0008] | -0.0295 [-0.0387, -0.0198] | 134 / 79 |
| 25 | 213 | -0.0065 [-0.0102, -0.0029] | -0.0303 [-0.0402, -0.0199] | 138 / 75 |
| 50 | 167 | -0.0094 [-0.0125, -0.0060] | -0.0416 [-0.0512, -0.0319] | 119 / 48 |

## Extended checkpoints (bar-(a) reviewers only)

n = 100 and n = 200 run only for reviewers meeting bar (a), a smaller and higher-volume reviewer set than the primary table, so don't read these rows as a continuation of the same curve; use the balanced panels below for that.

| n past | reviewers | approve rate | predictor | Brier (primary) | ECE | cost / decision | latency ms | accuracy (secondary) |
|---:|---:|---:|---|---:|---:|---:|---:|---:|
| 100 | 52 | 0.87 | (z) always-approve (p = 1) | 0.125 | 0.125 | $0 | 0 | 0.875 |
|  |  |  | (c) per-repo base rate | 0.102 | 0.100 | $0 | 0 | 0.877 |
|  |  |  | (e) reviewer's own approve rate, last n reviews | 0.097 | 0.079 | $0 | 0 | 0.871 |
|  |  |  | (a) frontier LLM + history | 0.095 | 0.133 | $0.00143 | 867 | 0.880 |
|  |  |  | (f) frontier LLM + pooled calibration only | 0.089 | 0.094 | $0.00143 | 867 | 0.880 |
|  |  |  | (g0) logistic, pooled a, b only (intercept forced to 0) | 0.088 | 0.093 | $0.00143 | 867 | 0.880 |
|  |  |  | (g) hierarchical logistic: pooled a, b + partially pooled per-reviewer intercept | 0.088 | 0.093 | $0.00143 | 867 | 0.879 |
|  |  |  | (d′) engine + verified state, uncalibrated | 0.096 | 0.134 | $0.00144 | 865 | 0.880 |
|  |  |  | (d) Personify: engine + state + pooled prior + per-user calibration | 0.089 | 0.091 | $0.00144 | 865 | 0.880 |
| 200 | 34 | 0.87 | (z) always-approve (p = 1) | 0.129 | 0.129 | $0 | 0 | 0.871 |
|  |  |  | (c) per-repo base rate | 0.103 | 0.098 | $0 | 0 | 0.874 |
|  |  |  | (e) reviewer's own approve rate, last n reviews | 0.099 | 0.083 | $0 | 0 | 0.878 |
|  |  |  | (a) frontier LLM + history | 0.097 | 0.136 | $0.00275 | 960 | 0.880 |
|  |  |  | (f) frontier LLM + pooled calibration only | 0.091 | 0.099 | $0.00275 | 960 | 0.880 |
|  |  |  | (g0) logistic, pooled a, b only (intercept forced to 0) | 0.091 | 0.101 | $0.00275 | 960 | 0.880 |
|  |  |  | (g) hierarchical logistic: pooled a, b + partially pooled per-reviewer intercept | 0.090 | 0.093 | $0.00275 | 960 | 0.880 |
|  |  |  | (d′) engine + verified state, uncalibrated | 0.099 | 0.145 | $0.00276 | 941 | 0.878 |
|  |  |  | (d) Personify: engine + state + pooled prior + per-user calibration | 0.092 | 0.098 | $0.00276 | 941 | 0.874 |

### (d) vs (f) pooled-only calibration, bar-(a) reviewers

| n past | reviewers | ΔBrier (left−right) [95% CI] | ΔECE (left−right) [95% CI] | left better / right better on Brier |
|---:|---:|---|---|---:|
| 100 | 52 | -0.0007 [-0.0062, 0.0046] | -0.0033 [-0.0138, 0.0069] | 30 / 22 |
| 200 | 34 | 0.0013 [-0.0049, 0.0075] | -0.0011 [-0.0165, 0.0140] | 16 / 18 |

### (g) hierarchical logistic vs (f) pooled-only calibration, bar-(a) reviewers

| n past | reviewers | ΔBrier (left−right) [95% CI] | ΔECE (left−right) [95% CI] | left better / right better on Brier |
|---:|---:|---|---|---:|
| 100 | 52 | -0.0009 [-0.0026, 0.0003] | -0.0012 [-0.0066, 0.0042] | 27 / 25 |
| 200 | 34 | -0.0004 [-0.0025, 0.0013] | -0.0059 [-0.0119, -0.0006] | 15 / 19 |

### (g0) pooled logistic map vs (f) pooled isotonic map: which pooled map is better, bar-(a) reviewers

| n past | reviewers | ΔBrier (left−right) [95% CI] | ΔECE (left−right) [95% CI] | left better / right better on Brier |
|---:|---:|---|---|---:|
| 100 | 52 | -0.0011 [-0.0026, 0.0000] | -0.0009 [-0.0047, 0.0024] | 30 / 22 |
| 200 | 34 | -0.0001 [-0.0016, 0.0011] | 0.0023 [-0.0005, 0.0052] | 12 / 22 |

### (g) vs (g0): the per-reviewer intercept alone, bar-(a) reviewers

| n past | reviewers | ΔBrier (left−right) [95% CI] | ΔECE (left−right) [95% CI] | left better / right better on Brier |
|---:|---:|---|---|---:|
| 100 | 52 | 0.0001 [-0.0006, 0.0008] | -0.0003 [-0.0055, 0.0052] | 30 / 22 |
| 200 | 34 | -0.0003 [-0.0013, 0.0008] | -0.0082 [-0.0150, -0.0021] | 22 / 12 |

### (d) vs (g) hierarchical logistic, bar-(a) reviewers

| n past | reviewers | ΔBrier (left−right) [95% CI] | ΔECE (left−right) [95% CI] | left better / right better on Brier |
|---:|---:|---|---|---:|
| 100 | 52 | 0.0003 [-0.0046, 0.0051] | -0.0021 [-0.0130, 0.0093] | 31 / 21 |
| 200 | 34 | 0.0018 [-0.0034, 0.0069] | 0.0049 [-0.0090, 0.0195] | 16 / 18 |

### (d) vs (e) reviewer's own approve rate, bar-(a) reviewers

| n past | reviewers | ΔBrier (left−right) [95% CI] | ΔECE (left−right) [95% CI] | left better / right better on Brier |
|---:|---:|---|---|---:|
| 100 | 52 | -0.0078 [-0.0153, -0.0007] | 0.0122 [-0.0027, 0.0288] | 34 / 18 |
| 200 | 34 | -0.0069 [-0.0144, -0.0004] | 0.0151 [0.0008, 0.0303] | 20 / 14 |

### (d) vs (a) raw frontier LLM, bar-(a) reviewers

| n past | reviewers | ΔBrier (left−right) [95% CI] | ΔECE (left−right) [95% CI] | left better / right better on Brier |
|---:|---:|---|---|---:|
| 100 | 52 | -0.0059 [-0.0110, -0.0003] | -0.0424 [-0.0581, -0.0263] | 35 / 17 |
| 200 | 34 | -0.0049 [-0.0107, 0.0013] | -0.0377 [-0.0575, -0.0175] | 25 / 9 |

## Does the gap widen with n? Balanced panels

Each panel holds the *same* reviewers at every level, so differences across n are not an artefact of who reaches which n. ΔBrier is left minus right (negative = the left predictor is better). The slope is per doubling of n over levels ≥ 10; a negative slope means the advantage grows.

| pair (left−right) | levels | reviewers | ΔBrier by n (mean) | slope per doubling [95% CI] |
|---|---|---:|---|---|
| d-f | 10/25/50 | 167 | 10: 0.0047, 25: 0.0018, 50: -0.0011 | -0.0025 [-0.0043, -0.0006] |
| d-f | 10/25/50/100 | 52 | 10: 0.0024, 25: -0.0025, 50: -0.0010, 100: -0.0007 | -0.0008 [-0.0031, 0.0013] |
| d-f | 10/25/50/100/200 | 34 | 10: 0.0037, 25: -0.0032, 50: -0.0017, 100: -0.0006, 200: 0.0013 | -0.0003 [-0.0024, 0.0017] |
| g-f | 10/25/50 | 167 | 10: -0.0008, 25: -0.0007, 50: -0.0006 | 0.0001 [-0.0002, 0.0004] |
| g-f | 10/25/50/100 | 52 | 10: -0.0007, 25: -0.0014, 50: -0.0005, 100: -0.0009 | 0.0000 [-0.0004, 0.0004] |
| g-f | 10/25/50/100/200 | 34 | 10: -0.0011, 25: -0.0014, 50: -0.0008, 100: -0.0012, 200: -0.0004 | 0.0001 [-0.0003, 0.0006] |
| g-g0 | 10/25/50 | 167 | 10: -0.0001, 25: -0.0002, 50: -0.0000 | 0.0000 [-0.0001, 0.0002] |
| g-g0 | 10/25/50/100 | 52 | 10: -0.0001, 25: -0.0004, 50: 0.0001, 100: 0.0001 | 0.0001 [-0.0001, 0.0003] |
| g-g0 | 10/25/50/100/200 | 34 | 10: -0.0001, 25: -0.0007, 50: -0.0002, 100: -0.0004, 200: -0.0003 | -0.0000 [-0.0003, 0.0003] |
| d-a | 10/25/50 | 167 | 10: -0.0048, 25: -0.0070, 50: -0.0094 | -0.0019 [-0.0038, -0.0000] |
| d-a | 10/25/50/100 | 52 | 10: -0.0052, 25: -0.0089, 50: -0.0078, 100: -0.0059 | -0.0002 [-0.0024, 0.0020] |
| d-a | 10/25/50/100/200 | 34 | 10: -0.0039, 25: -0.0093, 50: -0.0079, 100: -0.0050, 200: -0.0049 | 0.0001 [-0.0021, 0.0023] |

Unparseable LLM answers (fallback used): 0.

## Notes and caveats

- **Jev is not included**: the spec's other baseline needs Jev API access, which we don't have. Add it as another predictor on the same test points if access arrives.
- Label per (reviewer, PR): **not_approved** = CHANGES_REQUESTED, or a COMMENTED review with ≥ 1 substantive comment followed by new author commits before the reviewer approves; **approved** = APPROVED with no later CHANGES_REQUESTED from that reviewer. Approved-then-requested and comment-only PRs are dropped. Bots and self-reviews excluded. PR features are read as the PR stands at collection time (size may have grown after the review). Labels come only from the repos in the scan.
- Split: per reviewer, the last 25 labelled reviews are the test window (identical for every predictor and every n); checkpoint n gives each predictor the n reviews immediately before the window. Chronological only; no shuffling. A reviewer reaches n only with ≥ n + 25 reviews, so reviewer counts shrink as n grows (shown per row).
- Eligible reviewers: ≥ 50 labelled reviews and ≥ 5 not_approved. Extended checkpoints: n=100 for reviewers with ≥ 230 reviews and ≥ 10 not_approved; n=200 for reviewers with ≥ 230 reviews and ≥ 10 not_approved.
- **Predictors.** (z) always-approve, P = 1. (c) Laplace-smoothed per-repo approve rate over all collected reviewers' reviews before the test window; flat in n. (e) the reviewer's own Laplace-smoothed approve rate over the same n past reviews (0.5 at n = 0). (a) the frontier LLM with the n past reviews in context. (f) (a)'s exact scores passed through the *pooled* calibration prior only: no per-user correction, no lessons, never sees this reviewer's outcomes. (d) Personify: (a)'s prompt plus verified lessons → raw score → pooled prior + per-user correction fit on the n-window. (d′) is (d) before calibration.
- (g) Hierarchical logistic: logit(p) = a·logit(p_LLM) + b + u_reviewer, with a, b and the variance of u fit across the *other* reviewers' pooled windows and u_reviewer fit on this reviewer's own n past outcomes only (Gaussian prior, partially pooled). It reuses the cached (a) scores: no extra LLM calls. P(LLM) is clipped to [0.01, 0.99] before the logit. (g) was added after (d)'s result was known, so its verdict is exploratory.
- **What (d) − (f) isolates**: everything personal, i.e. the verified lessons in the prompt plus the per-user calibration correction. (f) − (a) isolates the pooled calibration. (d) − (a) is the sum.
- (a), (d) and (f) use the same model (`claude-haiku-5-5`); each prompt carries at most the 200 most recent past reviews, so at n above 200 (a)/(f) cannot use extra history while (d) can use the extra outcomes via calibration and lessons.
- Lessons: support ≥ 3, contradictions ≤ ⅓ of support, precision ≥ 0.10 above the reviewer's base rate, mined only from the n past reviews.
- Pooled prior: each *other* reviewer contributes their largest window among the primary levels (leave-one-reviewer-out), so primary results do not depend on whether extended levels were run. Those windows can post-date this reviewer's test period; accepted because the prior only learns how model confidence maps to outcomes. (f)'s prior is fit on plain (a)-style scores, (d)'s on engine+state scores, so each is calibrated on its own kind of raw score. At n = 0, (d) and (f) are the pooled prior alone.
- **Brier is the primary metric** (a proper scoring rule). Per-reviewer ECE uses 10 equal-width bins on a small test window, is noisy and biased upward, and a constant predictor can score low on it, so it is secondary and not gated. Test windows hold few not_approved labels, so individual reviewer scores are driven by a handful of events; the gates compare paired differences across reviewers with bootstrap CIs.
- Balanced panels hold the same reviewers at every level, so the widening test is not an artefact of which reviewers reach which n.
- Cost and latency per decision cover the LLM call at test time (+ calibration, negligible). Window warm-up calls are billed to total spend, not to per-decision cost. Cached responses report their original tokens/latency; only fresh calls count toward spend.
- Budget overshoot is bounded by `concurrency` in-flight calls. With `extendedFirst` (set automatically when the estimate exceeds the budget) the bar-(a) reviewers run through every level before the primary-only reviewers, so a budget cut trims primary-only reviewers and never the n=100/200 panel.
