"""
EXPLORATORY, POST-HOC robustness check (not part of the pre-registered analysis or verdict).

Question: is the personal gain image memorisation? The same image often appears in several of a user's judgments. If a test
judgment contains an image the user has already judged, a per-user vector over embedding differences can exploit that identity.
This script keeps only the test judgments whose two images appear NOWHERE in the user's first 200 judgments (a clean subset,
the same for every n) and recomputes the paired differences on it.

usage: python -I robustness.py <results.json.preds.npz> <meta.parquet> <out.md>
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np, pyarrow.parquet as pq
from pap_core import brier, accuracy, ece
from report import boot_ci, boot_indices, ci, fmt, slope_per_doubling

npz, meta_path, out_md = sys.argv[1:4]
Z = np.load(npz); users, rids, yt, preds, names, ns = Z["users"], Z["rids"], Z["y_test"], Z["preds"], list(Z["predictors"]), list(Z["ns"])
meta = pq.read_table(meta_path, columns=["ranking_id", "image_0_uid", "image_1_uid", "is_tie"]).to_pandas()
meta = meta[~meta.is_tie].drop_duplicates("ranking_id").set_index("ranking_id")
HIST, T, MIN_CLEAN = 250, 50, 10
img0 = meta["image_0_uid"].to_dict(); img1 = meta["image_1_uid"].to_dict()

clean_masks, overlap_rates, keep = [], [], []
for i in range(len(users)):
    r = rids[i]
    past = set(img0[int(x)] for x in r[:HIST - T]) | set(img1[int(x)] for x in r[:HIST - T])
    mask = np.array([(img0[int(x)] not in past) and (img1[int(x)] not in past) for x in r[HIST - T:]])
    overlap_rates.append(1.0 - mask.mean()); clean_masks.append(mask); keep.append(mask.sum() >= MIN_CLEAN)
keep = np.array(keep); overlap_rates = np.array(overlap_rates)
print(f"users {len(users)}; mean share of test judgments sharing an image with the first 200: {overlap_rates.mean():.3f}; users with >= {MIN_CLEAN} clean test judgments: {keep.sum()}")

idx = boot_indices(int(keep.sum()))
P = {n: {} for n in ns}
for ni, n in enumerate(ns):
    for pi, name in enumerate(names):
        P[n][name] = np.array([brier(preds[i, ni, pi][clean_masks[i]], yt[i][clean_masks[i]].astype(float)) for i in range(len(users)) if keep[i]])
    P[n]["acc_g"] = np.array([accuracy(preds[i, ni, names.index("g")][clean_masks[i]], yt[i][clean_masks[i]].astype(float)) for i in range(len(users)) if keep[i]])
    P[n]["acc_f"] = np.array([accuracy(preds[i, ni, names.index("f")][clean_masks[i]], yt[i][clean_masks[i]].astype(float)) for i in range(len(users)) if keep[i]])

# the same statistic on the full test windows for the same users, for a like-for-like comparison
full = {n: {name: np.array([brier(preds[i, ni, pi], yt[i].astype(float)) for i in range(len(users)) if keep[i]]) for pi, name in enumerate(names)} for ni, n in enumerate(ns)}
L = ["## Exploratory robustness check: is the personal gain image memorisation? (post-hoc, not pre-registered, not in the verdict)", "",
     f"The same image often appears in several of one user's judgments. On average **{100*overlap_rates.mean():.1f}%** of a user's test judgments (201–250) contain an image that already appeared in their first 200 judgments. "
     f"This check keeps only test judgments with **no image shared with the user's first 200 judgments** (the same clean subset at every n) and recomputes the paired Brier differences, for the {int(keep.sum())} users with at least {MIN_CLEAN} such judgments. "
     "It does not use captions, so prompt-level overlap (a related prompt, not the same image) is not removed.", "",
     "| n | ΔBrier (g − f), clean subset [95% CI] | ΔBrier (g − f), same users, all 50 test judgments | ΔBrier (g − g0), clean subset [95% CI] | Δaccuracy (g − f), clean subset |", "|---:|---|---|---|---|"]
for n in ns:
    cf = P[n]["g"] - P[n]["f"]; c0 = P[n]["g"] - P[n]["g0"]; ff = full[n]["g"] - full[n]["f"]
    L.append(f"| {n} | {ci(boot_ci(cf, idx), 5)} | {ci(boot_ci(ff, idx), 5)} | {ci(boot_ci(c0, idx), 5)} | {ci(boot_ci(P[n]['acc_g'] - P[n]['acc_f'], idx), 5)} |")
sl_ns = [10, 25, 50, 100, 200]
d_clean = np.stack([P[n]["g"] - P[n]["f"] for n in sl_ns], axis=1)
L += ["", f"Widening slope of ΔBrier(g − f) on log2(n), clean subset: {ci(boot_ci(slope_per_doubling(d_clean, sl_ns), idx), 5)} per doubling of n.", ""]
open(out_md, "w").write("\n".join(L) + "\n")
print("wrote", out_md)
