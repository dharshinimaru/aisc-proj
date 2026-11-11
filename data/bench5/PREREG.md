# Pre-registration: "which milk?": does a personal model predict WHICH product a shopper buys, better than pooled, their own habit, and a frontier LLM with their order history? (Instacart, bench5)

**Status: FROZEN at the commit that adds this file. Written before any test-user label was read (no predictor was scored on any test user)
and before any LLM call.** Deviations go under "Deviations" in `data/bench5/report.md`; verdicts are computed exactly as in section 9.

Date registered: 2026-11-10. Author: Track A (benchmark + calibration). Style and statistics follow `data/bench2/PREREG.md` and `data/bench3/PREREG.md`.

## 1. Question

When a user is about to buy something in a category, can a personal model say which product, and does it beat (1) a pooled model, (2) the
user's own habit, (3) a frontier LLM that is given the user's order history as text and gets the same pooled calibration the other models get?

## 2. Data (verified)

Instacart Market Basket, from the public Hugging Face mirror `attik/Instacart-Market-Basket-Analysis` (the six original Kaggle CSVs). Verified
exactly: orders 3,421,083; order_products__prior 32,434,489; order_products__train 1,384,617; products 49,688; aisles 134; departments 21; users 206,209.
Raw files live in `data/bench5/raw/` (gitignored).

**Orders.** An order is usable if its contents are published (`prior` + `train`; Kaggle's `test` orders have no contents). Users are ordered by
`order_number` over usable orders only. This is how "≥ 35 orders" is read (30 history + 5 test orders must all have contents).
The dataset has no calendar dates; the "date" of an order is its day-of-week, hour and days since the previous order.

## 3. Task, decisions, candidates

* **Eligible users:** ≥ 35 usable orders: **23,437** users. **Test window** = each user's last 5 usable orders. **History at checkpoint n** = the n
  usable orders immediately before the window, n ∈ {0, 3, 10, 30} (static: earlier window orders are never history for later window orders).
* **Decision** = (user, window order, aisle) such that the user bought **exactly one** product from that aisle in that order. (order, aisle) groups with
  2+ items are excluded and counted. Built counts: dev 137,840 decisions (181,616 groups; 24.1% excluded); **test 549,719 decisions** (727,833 groups;
  24.5% excluded). Per order, 76.2% of dev window orders have ≥ 1 aisle with 2+ items (test value reported after the run).
* **Options** at checkpoint n: up to 20 candidates + "other". Candidates = the user's products in that aisle within the n history orders, most frequent first
  (ties: most recently bought, then product id), at most 20; filled to 20 with the aisle's most popular products not already listed (aisle has fewer than 20
  products → fewer candidates). "other" is always last. **Truth** = the bought product, or "other" if it is not a candidate. Every predictor gets the same options.
  Truth-is-"other" rates are reported per checkpoint (dev: 41.5% / 23.9% / 17.1% / 13.4% at n = 0 / 3 / 10 / 30).
* **Popularity** = purchase counts over every order outside any eligible user's test window (all orders of non-eligible users, pre-window orders of eligible
  users). No test-window label enters it. Aisle top lists, shares and the "other" mass of (p) come from it.
* **Splits.** Eligible users split 20% dev (4,687) / 80% test (18,750) by `default_rng(20261110)`. **Test users get 10 user-level folds** (1,875 each), used for every
  pooled fit and calibration (a user's own fold never contributes to anything that scores them). Dev users have 5 folds used only for development.

## 4. Predictors (each outputs a probability over the options)

Features are computed from the history block only (for a test decision the n orders before the window; the decision's own order contributes only its date).

* **(p)** pooled aisle popularity: candidate k gets `(pop_k + 1) / (A + P)` (A = aisle total, P = #products in aisle); "other" gets the remaining mass (≥ 0.001).
* **(last)** the product bought most recently in this aisle (latest history order containing the aisle; if several, the last added to cart): `λ·1[k = last] + (1−λ)·p_k`; no
  aisle history → (p). **λ = 0.7 for n = 3, 10, 30** (frozen on dev).
* **(e)** habit baseline: `(c_k + α·p_k) / (N + α)` with c_k = the user's purchases of k in this aisle within history, "other" c = purchases of products beyond the 20 listed,
  N = all the user's aisle purchases in history. **α = 0.5 / 1 / 1 for n = 3 / 10 / 30.**
* **(g0)** pooled conditional logit over the 21 options: score = `x_k · w`, softmax over options; 17 features (`FEATS` in `features.py`): for candidates: in-history flag, frequency
  (purchases ÷ history orders), log(1+count), is-last flag, 1/(1+orders since last bought), log(1+days since last bought)/6, log popularity share/5, cosine of the product-name embedding to the
  count-weighted mean embedding of the user's past products in the aisle, cosine to the mean embedding of all the user's past items, is-filler flag, 1/(1+rank in list);
  for "other": intercept, log(1+#distinct past products in aisle), share of history orders containing the aisle, any-aisle-history flag, share of aisle purchases covered by its 20 most
  popular products, log(1+#past products beyond the 20 listed). Embeddings: local `sentence-transformers/all-MiniLM-L6-v2` on product names (384-d; PCA-16 for (g)).
  L2 = 1e-4 on `w` (mean NLL objective, L-BFGS-B, 150 iterations). **One `w` per (checkpoint n, fold)**, fitted on the test-window decisions of the **other 9 folds** at that
  checkpoint (cross-fit by user fold). Dev users are never used to fit a test model.
* **(g)** (g0) plus per-user preference parameters `v_u` (19-d), partially pooled: score += `z_k · v_u`, where z = [PCA-16 product-name embedding of the option **for options the user has
  not bought in the history** (taste for new products) (16); in-history flag, frequency (loyalty); "other" indicator (variety-seeking) (3)]. `v_u = τ ∘ u`, `u ~ N(0, I)`; MAP by L-BFGS-B
  on the user's own history decisions with the pooled score as offset. The user's training decisions are **leave-one-order-out inside the n-order history block**: each history order's
  single-item aisles are predicted from the other n−1 history orders (candidates and features rebuilt the same way, dated as if it were the next order). No window order or label is used.
  n = 0: no history, (g) = (g0). **(τ_emb², τ_sc²) = (0.01, 0.1) for n = 3, (0.01, 0.1) for n = 10, (0.01, 0.03) for n = 30** (grid {0.001, 0.01, 0.03, 0.1} × {0.01, 0.03, 0.1, 0.3}, chosen by
  mean Brier on dev). The pooled `w` used as offset is the user's fold's `w`.
* **(L)** `claude-sonnet-5-5`, one independent call per decision, section 5.
* **(L+cal)** (L) with pooled calibration: floor `p_k ← max(p_k, 1e-4)`, then `q_k ∝ exp(a·log p_k + b·1[k = other])`; **(a, b) per checkpoint**, fitted by minimising multiclass log loss
  (Newton/L-BFGS, unregularised) on the LLM-sample decisions of **the other 9 folds** (cross-fit by fold; ≈ 90 users). Temperature `a` plus a Platt-style intercept `b` on the "other" slot.
* **(S)** exploratory, outside verdicts: `q ∝ exp(α·log g_k + β·log (L+cal)_k)`, (α, β) per checkpoint, fitted on other folds' sample decisions, cross-fit.

Development (dev users only): the feature set, the (g) parametrisation (an earlier version with a plain 16-d embedding vector for all options and 9 scalar weights was tried and rejected on dev: it hurt at
n = 30) and the hyperparameters above. Dev numbers at the frozen settings, Brier: (g0) 0.7587 / 0.5939 / 0.5374 / 0.5260 and (g) 0.5904 / 0.5338 / 0.5244 at n = 0 / 3 / 10 / 30.
**The dev gain of (g) over (g0) is small (≈ −0.002 to −0.004) and does not widen with n; the test verdicts may well come out "no".**

## 5. The LLM (L): prompt, calls, sample, cost

* **Sample:** 100 test users, 10 per fold, drawn by `src/bench/instacart/sample.py` with `default_rng(20261112)` from user ids and folds only (`data/bench5/sample.json`). **All decisions of each
  sampled user at all four checkpoints** (≈ 29 decisions per user per checkpoint).
* **Prompt (frozen).** *system:* "You predict which product a particular grocery shopper will buy in a given aisle. You are shown the shopper's recent orders (oldest first), then a new order in
  which the shopper bought exactly one product from one aisle. Give a probability for every listed option. The last option, 'other', means any product that is not listed. Use the history (loyalty to
  products, variety seeking, reorder habits, product attributes such as organic, size or flavour). Reply with only a JSON object {"probs": [...]} with exactly one probability per option, in the order
  listed, summing to 1."
  *user, block 1 (carries `cache_control: ephemeral`):* `Recent orders of this shopper (oldest first):` then one line per history order `Order i of n (Tue 10:00, 7 days after the previous order): name; name; ...`
  (products in add-to-cart order), or `No past orders are available for this shopper.` for n = 0. *block 2:* `New order (Wed 09:00, 14 days after the previous order).` / `Aisle: <aisle name>` /
  `The shopper bought exactly one product from this aisle. Options:` / `1. <product name>` … `k. <product name>` / `<k+1>. other (any product not listed above)` / `Give the probability of each option.`
  Options are in the same order every predictor sees (most frequent first). No product ids, aisle or department labels on history items.
* **Call settings:** as bench3 (`thinking: {"type": "between_tools"}`, structured output with a JSON schema `{probs: number[]}`, no sampling parameters, no fallback model, `max_tokens` 600, SDK `max_retries` 4).
  Output handling: parse, clip at 0, require length = #options and sum > 0, renormalise. A response that fails is retried once; if it still fails it gets the uniform distribution and is **counted and
  reported** (with a sensitivity table that drops those decisions from every predictor).
* **Caching:** each (user, n) group's first call is made alone (writes the history cache), the rest run concurrently (8 threads, 6 groups in parallel); a response cache on disk keyed by SHA-256 of the
  full request body, so reruns are free and each prompt has one answer. The key is read from `~/.personify/anthropic_key` inside the script and never printed, logged or exported.
* **Cost control: `--max-cost 40`.** The script computes a cache-aware dry-run estimate before any call (tokens ≈ characters / 3.2, 1 cache write + the rest cache reads per (user, n ≥ 1) group, ~140 output tokens per
  call; Sonnet 5.5 list prices input $2.00, cache write $2.50, cache read $0.10, output $10.00 per MTok). Then a **3-call smoke test** (one decision each at n = 0, 3, 10 of the first sampled user; it prints
  only validity and token usage, not the answers); the estimate is re-based on its measured tokens-per-character. **If the re-based estimate × 1.25 ≤ $40 the run proceeds without waiting; otherwise users are cut,
  never checkpoints**, by this deterministic rule: repeatedly remove the last-listed user from the fold with the most remaining users (ties: lowest fold) until estimate × 1.25 ≤ cap. Live metering stops the run before
  any call that would exceed $40 of actual spend, and the report says so.
* **Reported per decision:** USD per call (cache-writing and cached calls separately, mean per decision by n), latency p50 / p99 of API wall-clock (cached responses from disk excluded).
  **(g):** $0 API; size = parameter counts and bytes (pooled `w`: 17 floats; `v_u`: 19 floats = 76 bytes/user; product tables: PCA-16 3.2 MB, 384-d embeddings 76 MB; the MiniLM model is only needed for new products);
  CPU inference time on this machine, single thread: per-user fit from n history orders, and scoring one decision, from feature construction through softmax (embedding lookup assumed precomputed).

## 6. Metrics and intervals

* Per decision, over the valid options (candidates + other): **multiclass Brier** `Σ_k (p_k − 1[truth = k])²` (primary; 0 to 2), **log loss**, **top-1 accuracy**, and the top-1 confidence for **ECE** (10 equal-width
  bins; pooled over all decisions of the set at a checkpoint = headline ECE; mean of per-user ECEs also reported, with the caveat that ~29 decisions per user make it noisy; Phase 1's "ECE per user").
* Per user = mean over that user's decisions; population value = mean over users (each user weighs equally). Paired differences are taken per user and averaged.
* **Bootstrap:** over users, 10,000 resamples, `default_rng(1)`, percentile 95% intervals, the same resamples for every statistic of a set. Also reported: users on each side of 0, per-fold means.
* **Widening slope** of (g − g0): per user, OLS slope of ΔBrier on log2 n over n ∈ {3, 10, 30} (n = 0 excluded: log2 0 undefined, (g) = (g0) there by construction); mean over users with bootstrap interval.

## 7. Not in scope / constraints

No tuning on test users or on the LLM sample: prompt, calibration, sample, hyperparameters and rules are fixed here; one model, one prompt. Infrastructure failures are resumed from the response cache, not re-prompted.
The key is never printed; the report contains counts, tokens and costs, not request bodies. Raw data is gitignored.

## 8. Known limitations, stated up front

* **Small expected personal effect.** On dev (g) ≈ (g0) + small; V1 may fail or hold by a hair. V3 uses 100 users, so a "no" can mean "not shown at this size".
* **The options are a design choice.** Candidates come from the history block only, so at n = 0 the truth is "other" for 41.5% of dev decisions and (p) has nothing personal; at n = 30 13.4%.
  The most-frequent-first ordering itself carries habit information, and every predictor, the LLM included, sees it.
* **(p)'s "other" mass is fixed by popularity coverage and does not adapt to n**, so (p) is a weak baseline at n ≥ 3 (dev Brier rises from 0.76 to 1.06). (e) and (last) are the meaningful baselines.
* **(g)/(g0) learn from ≈ 17k other users' decisions; (L) sees none, and its calibration comes from ≈ 90 users.** That is the intended comparison (product with a pooled model vs a frontier LLM given history).
* **Orders of an Instacart user are anonymised and sampled;** no calendar dates, no prices. Only the last order of each user is `train`; usable orders end there.
* **Several items from one aisle in an order (24.5% of groups) are excluded**, so the task is "choose one" and says nothing about multi-buy.
* **Contamination:** Instacart is public and may be in (L)'s training data; not measurable here.
* **Single prompt, one sample per decision at default sampling;** per-decision noise is not averaged. (L) sees names only, (g) also embeddings of names; neither sees prices or images.

## 9. Pre-registered verdicts (checkpoint n = 30; 95% user-bootstrap interval excludes 0)

* **V1 PERSONAL MATTERS** iff mean ΔBrier(g − g0) < 0 and its interval's upper bound < 0, on all test users.
* **V2 BEATS HABIT** iff mean ΔBrier(g − e) < 0 and its interval's upper bound < 0, on all test users.
* **V3 BEATS FRONTIER** iff mean ΔBrier(g − L+cal) < 0 and its interval's upper bound < 0, on the LLM sample.
Otherwise the verdict is NO, reported with sign and interval. All three are reported at every checkpoint (n = 0, 3, 10, 30) together with the widening slope; only n = 30 enters the verdicts.
(S), accuracy, log loss, ECE, cost, latency and per-fold tables are reported and do not enter verdicts.

## 10. Observed before registering

Structural counts only: eligible users, split sizes, fold sizes, the number of (order, aisle) groups and single-item decisions per split, the excluded-group rate per split (these use test users' order contents but no
predictor was scored and no truth-is-"other" rate or any product-level statistic was computed on test users). Everything else observed was on **dev users**: truth-is-"other" rates, baselines'
smoothing, (g0) and (g) fits and their Brier/log loss/top-1, hyperparameter grids. A bug found on dev and fixed before registering: the first version let earlier window orders serve as context for later window
decisions; context is now the static n-order history block. No test-user decision features were generated, and no LLM call has been made.
