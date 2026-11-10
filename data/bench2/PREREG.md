# Pre-registration: does "personal beats pooled" hold where taste should matter? (Pick-a-Pic v2)

**Status: FROZEN at the commit that adds this file. Written before any preference label was read, aggregated or printed.
No changes after that commit.** Anything that deviates from this document in the final analysis must be listed under
"Deviations" in `data/bench2/report.md` with its reason, and the verdict is computed exactly as specified here.

Date registered: 2026-11-10. Author: Track A (benchmark + calibration).

## 1. Question and hypothesis

The GitHub PR benchmark found that calibration is where the measurable value is, and that learning one reviewer on top of a
good pooled calibrator added nothing (verdict: personal does not beat pooled). Code review may be a domain where taste does
not matter much. Pick-a-Pic (which of two generated images a person prefers) is one where it plausibly does.

**H1 (personal beats pooled):** a per-user preference vector over CLIP embedding differences, learned online from a user's own
past picks, improves Brier score over the same model with the vector forced to zero, and the improvement grows with the number
of past picks.

## 2. Data

* **Dataset:** Pick-a-Pic v2 (user, caption, two images, which one the user preferred).
* **Source actually used: the Hugging Face mirror `liuhuohuo2/pick-a-pic-v2`, not the official repo.**
  The official `yuvalkirstain/pickapic_v2` and `yuvalkirstain/pickapic_v2_no_images` return HTTP 401 for every request without
  credentials (private or removed) and no "no images" variant is available. The mirror has exactly the official split sizes:
  train 959,040; validation 20,596; test 20,716; validation_unique 500; test_unique 500 (1,001,352 rows).
* **Mirror revision:** `f602d48e244a68f04e9bcb6ca2a9ed5bcb578576` (last modified 2025-10-28T17:15:02Z).
* **Shards:** 674 parquet files (`data/*.parquet`: 645 train, 14 test, plus validation and the two unique splits).
* **Metadata read:** only the columns `user_id, created_at, ranking_id, has_label, label_0, label_1, image_0_uid, image_1_uid`
  from every shard, by HTTP range requests (image bytes were not downloaded). Of the label columns only the derived tie flag
  `is_tie = (label_0 == label_1)` was kept in the metadata file; the preference direction was not stored.
* **Metadata file** `data/bench2/cache/meta_v2.parquet` (1,001,352 rows, written by `src/bench/pickapic/fetch_meta.py`):

  | record | value |
  |---|---|
  | rows | 1,001,352 |
  | shards | 674 |
  | shard-list SHA-256 (sorted shard file names joined by `\n`) | `ac30a67f4348221e4fda1a9edac6a7aa971e0704c83db09d2f62ca5b6a4fe837` |
  | file SHA-256 | `f7561d1cc053a2ff6679c3e958fd6b41d518787d7cfe8501062062f4d790a4d4` |
  | file size (bytes) | 85,798,280 |
  | content digest (order- and encoding-independent, defined in `src/bench/pickapic/digest_meta.py`) | `f56474d4735e660700b972ab6fce53a6c8143ab823cb793491bcfdeea93f8cc8` |
  | written with | pyarrow 22.0.0 |

  The file SHA-256 can differ across pyarrow versions; the content digest is the reproducibility check.
* **Ties:** judgments with `has_label = false` (112,366 rows) are exactly the ties and are dropped. Judgments duplicated across
  the `*_unique` splits are de-duplicated by `ranking_id` (1,000 duplicates). After this: 888,133 non-tie judgments from
  5,871 users.

## 3. Population and per-user protocol

* **Selected users: every user with at least 250 non-tie judgments** (all five splits pooled, de-duplicated): **654 users**.
  (Facts observed at registration: ≥100 → 1,257 users; ≥200 → 777; ≥250 → 654; ≥300 → 576.)
* **Order:** each user's judgments sorted by `created_at`, ties broken by `ranking_id`.
* **History used:** the user's **first 250** non-tie judgments. Judgments 201–250 are the **test window** (T = 50). The past
  pool is judgments 1–200. Checkpoint **n ∈ {0, 10, 25, 50, 100, 200}** gives a predictor the n judgments immediately before
  the test window (judgments 201−n … 200). Every selected user reaches every checkpoint, so every panel is balanced.
* **Leakage rule.** Models used as a base: CLIP ViT-L/14 (OpenAI; not trained on Pick-a-Pic) and, for (pks) only, PickScore
  (trained on Pick-a-Pic **v1**). Every model we fit ((f), (g)) is trained only on users **other than** the user being
  predicted (§5). Users are therefore taken from all splits, not only the test split. PickScore is only evaluated on users
  absent from Pick-a-Pic v1 (§6). (Facts observed at registration, from v1 user ids with consistent id space: 529 of the 654
  selected users also appear in v1, 526 of them in v1 train; **125 are absent from v1 entirely**.)
* **Cross-user time:** pooled models are trained on other users' data regardless of calendar time (no cross-user chronological
  split); this is disclosed, not corrected.

## 4. Features (no LLM, no API)

* Per judgment: L2-normalised **CLIP ViT-L/14** embeddings (768-d, OpenAI `openai/clip-vit-large-patch14`, revision
  `32bd64288804d66eefd0ccbe215aa642df71cc41`) of image 0 (`e0`), image 1 (`e1`) and the caption (`t`).
* **Embedding source: precomputed, verified, not recomputed at scale.** The images exist only inside ~300 GB of parquet
  shards (the per-image S3 URLs return 403) and measured download throughput was ≈ 16–20 MB/s (≈ 4–5 hours of transfer plus
  compute). Instead the embeddings are taken from `aniketr/pickapic-embeds` (revision
  `5b38c5808fac0bc9641ba13121ca8a6313bb81c0`), file `embeddings/pickapic_v2-clip-l14.zip` (8,707,085,652 bytes, LFS SHA-256
  `a12acc89684f62967ab9848d3f33e9066f1c61961815aed82f1a877f79c945b4`), members `*-no-ties/*.pt`, fields
  `ranking_ids_record`, `text_features_record` (1×768), `image_features_record` (2×768), `user_pref_record` (the label).
  Loaded with `torch.load(weights_only=True)` and a narrow NumPy-array allowlist; rows joined to the metadata by `ranking_id`.
* **Fidelity verification (done before registration, `src/bench/pickapic/spot_check.py`):** 100 judgments were embedded locally
  with the OpenAI model from the dataset's own image bytes and captions and compared with the precomputed vectors: cosine
  **1.00000 (mean and min)** for image 0, image 1 and the caption; control (local image 0 vs precomputed image 1) mean 0.719.
  Also observed: all 32,768 rows of one part joined to the metadata by `ranking_id`, user ids agreed on all rows, no ties, norms 1.0.
  This replaces "run locally" for the full set; the check script is committed and the verification result is recorded again in the report.
* **Feature vector** `x = [d, s]` where `d = e0 − e1` (768) and `s = t·e0 − t·e1` (1). Each of the 769 features is divided by its
  standard deviation over the model's training set (no centering). `z` = the 768 standardised `d` coordinates.
* **Label** `y = 1` iff the user preferred image 0 (`user_pref_record[0] > user_pref_record[1]`).
* Rows without embeddings are dropped and their number reported. If more than 1% of the selected users' judgments lack
  embeddings the analysis is reported as degraded.

## 5. Predictors (all predict P(user picks image 0))

* **(z)** 0.5.
* **(pos)** the user's own position bias: `(k + 1) / (n + 2)`, k = picks of image 0 among the n past judgments (0.5 at n = 0).
* **Folds.** Selected users are shuffled with `numpy.random.default_rng(20261110)` and dealt round-robin into 10 folds.
  For users in fold k, every model is trained on **all non-tie judgments of every v2 user except the selected users in fold k**
  (non-selected users and the selected users of other folds, all their judgments).
* **Calibration users C (per fold):** a seeded (`default_rng(1000 + k)`) random sample of
  `min(300, 20% of)` the training users that have ≥ 120 non-tie judgments. C's judgments are **never** used to fit the base model.
* **(f) POOLED** (the production design): (i) L2-regularised logistic regression `σ(w·x + c)` on the standardised `x`
  (scikit-learn `LogisticRegression`, lbfgs, max_iter 300), fit on all training judgments of non-C users; the inverse
  regularisation strength C ∈ {0.0003, 0.003, 0.03, 0.3} is chosen by 3-fold user-grouped cross-validation minimising
  log-loss on a seeded 150,000-row subsample of those training judgments. Its raw score is `s_f = w·x + c`.
  (ii) **Platt calibration** `p = σ(a_f · s_f + b_f)`, `(a_f, b_f)` from an unregularised logistic fit of `y` on `s_f` over the
  first 250 judgments of each user in C.
* **(g) PERSONAL.** `logit p = a_g · s_f + b_g + v_u · z`, with `v_u ∈ R^768` a per-user vector, prior `v_u ~ N(0, τ² I)`.
  * `(a_g, b_g, τ²)` are fit on the users in C (their first 250 judgments), partially pooled with the variance fit across
    users: for each τ² in {1e-4, 3e-4, 1e-3, 3e-3, 1e-2, 3e-2, 1e-1}, run 4 rounds of alternating MAP: (a) each user's `v_u`
    given `(a, b)` by L-BFGS ridge-logistic with prior precision 1/τ², (b) `(a, b)` given the `v_u` offsets by a 2-parameter
    logistic fit (start `(a_f, b_f)`). Then score each τ² by **learning-to-learn log-loss**: for every user in C fit `v_u` on
    judgments 1–70 (with that τ²'s `(a, b)` fixed) and compute log-loss on judgments 71–120. The τ² with the lowest mean
    log-loss is chosen; its `(a, b)` become `(a_g, b_g)`.
  * **At prediction time** for a selected user at checkpoint n ≥ 1: `v_u` = MAP over **that user's own n past judgments only**
    (offset `a_g · s_f + b_g`, prior `N(0, τ² I)`), then predict the 50 test judgments. For n = 0, `v_u = 0`.
* **(g0)** identical to (g) with `v_u` forced to 0: `logit p = a_g · s_f + b_g`. It isolates the personal part. Expected to be
  nearly identical to (f); it differs only because `(a_g, b_g)` are estimated jointly with the random effects.
* **(pks)** PickScore off the shelf plus the same pooled Platt step — conditions in §6.
* **Optimisation failures:** non-convergence within the iteration cap keeps the last iterate and is counted and reported.
  No user is dropped for numerical reasons.

## 6. PickScore (pks) — conditions

PickScore (`yuvalkirstain/PickScore_v1`, revision `a4e4367c6dfa7288a00c550414478f865b875800`) was trained on Pick-a-Pic **v1**.
(pks) is evaluated **only on selected users absent from v1 entirely** (125 users at registration) and only if all hold:
(i) at least 40 such users remain; (ii) the precomputed PickScore embeddings (`pickapic_v2-pickscore-v1.zip`, 11,560,930,574
bytes, LFS SHA-256 `73ae3584cad2df19fc9bd4044773c1b1f39675f848d24d1e4328460bf906ca56`) join cleanly by `ranking_id` and
reproduce locally computed PickScore scores on ≥ 50 judgments (cosine ≥ 0.999 of the embedding vectors, or equivalent score
agreement); (iii) the PickScore logit scale can be read from the model. If any condition fails, (pks) is **skipped and the
report says which**. When run: `p = σ(a_p · (PS0 − PS1) + b_p)`, `PS = logit_scale · cos(text, image)`, `(a_p, b_p)` fitted on the
same C users as `(a_f, b_f)`. (pks) is reported on that subset together with (z), (pos), (f), (g0), (g) **on the same users**, as
a secondary table. It is not part of the verdict.

## 7. Metrics, intervals, widening

* Per user and checkpoint, on the 50 test judgments: **Brier (primary)**, accuracy (predict image 0 if p > 0.5; p = 0.5
  counts 0.5), and ECE (10 equal-width bins). Population summaries are means over the 654 users.
* **Paired differences** (g−f) and (g−g0) at every n for Brier (primary), ECE and accuracy, per user then averaged, with the number
  of users on each side.
* **Intervals:** non-parametric bootstrap over users, 10,000 resamples, `default_rng(1)`, 95% percentile intervals; the same
  resamples are used for every statistic.
* **Widening test:** for each user, the ordinary-least-squares slope of ΔBrier(g−g0) on log2(n) over n ∈ {10, 25, 50, 100, 200};
  reported as the mean slope per doubling of n with its bootstrap interval.
* **Learning-curve table:** mean Brier, ECE and accuracy per predictor per n.

## 8. Pre-registered verdict

**PERSONAL PASSES if and only if both hold:**

1. For **each** n ∈ {50, 100, 200}: mean ΔBrier(g−g0) < 0 **and** the 95% bootstrap interval's upper bound < 0
   ("the CI excluding 0 at n ≥ 50" is operationalised as every checkpoint at or above 50, not any one of them), and
2. the widening slope's mean < 0 **and** its 95% interval's upper bound < 0.

**Otherwise PERSONAL FAILS.** (g−f) is reported alongside as descriptive evidence and does not enter the verdict. The report
will state the verdict in one line.

## 9. Compute and reproducibility reporting

* No API calls. The report lists wall-clock time per stage (data/embedding load, fits, evaluation) and the hardware
  (Apple M5 Pro, ~25.8 GB RAM, PyTorch MPS available; scikit-learn / SciPy / NumPy on CPU).
* The report records the final values of the digests above, the library versions, the seeds, the git commit of the analysis
  code, and the number of rows/users dropped at each step.
* Code under `src/bench/pickapic/`. Analysis code is written after this registration; any change to it that alters a reported
  number after the first full run is a deviation and is listed.

## 10. Deviations from the brief (registered up front)

1. **Dataset source:** the mirror above instead of `yuvalkirstain/pickapic_v2`, because the official repos are inaccessible (§2).
2. **Eligibility ≥ 250, not ≥ 200** non-tie judgments: an n = 200 checkpoint also needs a test window; 250 = 200 + 50, and gives
   a balanced panel for the widening test.
3. **Embeddings precomputed and verified, not computed locally for every image** (§4), because of ~300 GB of image transfer.
4. **Leakage handling** by user-exclusion rather than only the official test split (§3), with PickScore restricted to v1-absent users.
5. **(g0)** is defined as the hierarchical fit with `v_u = 0`, which is not identical to (f) (§5).
6. The verdict's "n ≥ 50" is operationalised as all of n ∈ {50, 100, 200} (§8).
7. A test window of 50 judgments per user.

## 11. Observed before registering (no results among them)

Counts and structure only: split sizes; tie counts; users per eligibility threshold; v1/v2 user overlap; one embedding part's
field names, shapes, norms and join coverage; the embedding fidelity cosines in §4; download throughput. The
`user_pref_record` field (the preference labels) was held in memory by `torch.load` whenever an embedding part was opened
(one v2 part in three runs: structure inspection, the id-join check, the fidelity spot-check; and all 23 Pick-a-Pic v1 parts
while extracting v1 user ids with `v1_users.py`, which keeps only `user_ids_record`). It was never printed, aggregated, or used
for any statistic or decision.
