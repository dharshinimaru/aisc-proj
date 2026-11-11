"""
Stage 2b (PREREG section 6): PickScore off the shelf + pooled Platt, on the selected users absent from Pick-a-Pic v1.
Uses the SAME calibration users per fold as run.py (read from its results file) so (pks) shares (f)'s calibration set.
Writes a markdown section that report.py appends (secondary; not part of the verdict).

usage: python -I run_pks.py <feat_dir> <results.json> <v1_users.json> <out.md>
"""
import json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from pap_core import *
from report import LABEL, boot_ci, boot_indices, ci, fmt

feat_dir, results_path, v1_path, out_md = sys.argv[1:5]
HIST, T, NS, MIN_ABSENT = 250, 50, [0, 10, 25, 50, 100, 200], 40
R = json.load(open(results_path))
v1 = set().union(*[set(v) for v in json.load(open(v1_path)).values()])
rid, uid, ts, y = (np.load(os.path.join(feat_dir, f"{k}.npy")) for k in ("rid", "uid", "ts", "y"))
order = np.lexsort((rid, ts, uid)); rid, uid, y = rid[order], uid[order], y[order]
ps_rid, ps_diff = np.load(os.path.join(feat_dir, "ps_rid.npy")), np.load(os.path.join(feat_dir, "ps_diff.npy"))
pos = {int(r): i for i, r in enumerate(ps_rid)}
ps = ps_diff[np.array([pos[int(r)] for r in rid])].astype(np.float64)
users, starts, counts = np.unique(uid, return_index=True, return_counts=True)
start_of = dict(zip(users.tolist(), starts.tolist()))
by_user = {r["user"]: r for r in R["results"]}
absent = {u for u in by_user if u not in v1}
print(f"selected users absent from v1: {len(absent)} (need >= {MIN_ABSENT})")

def sl(u, n=HIST): a = start_of[u]; return slice(a, a + n)
rows = []
for f in R["folds"]:
    cal = f["calibration_user_ids"]
    a_p, b_p = fit_ab(np.concatenate([ps[sl(u)] for u in cal]), np.concatenate([y[sl(u)].astype(float) for u in cal]))
    for u in f["held_user_ids"]:
        if u not in absent: continue
        te = slice(start_of[u] + HIST - T, start_of[u] + HIST)
        p = sigmoid(a_p * ps[te] + b_p); yt = y[te].astype(float)
        m = {"brier": brier(p, yt), "ece": ece(p, yt), "acc": accuracy(p, yt)}
        rows.append({"user": u, "fold": f["fold"], "a_p": a_p, "b_p": b_p, "m": m})
if len(rows) < MIN_ABSENT:
    open(out_md, "w").write(f"## (pks) PickScore\n\nSkipped: only {len(rows)} selected users are absent from Pick-a-Pic v1 (PREREG §6 requires ≥ {MIN_ABSENT}).\n"); sys.exit(0)

sub = [by_user[r["user"]] for r in rows]; idx = boot_indices(len(sub))
def col(pred, metric, n): return np.array([s["n"][str(n)][pred][metric] for s in sub])
pk = {metric: np.array([r["m"][metric] for r in rows]) for metric in ("brier", "ece", "acc")}
L = ["## (pks) PickScore off the shelf (secondary; not part of the verdict)", "",
     f"PickScore (`yuvalkirstain/PickScore_v1`) was trained on Pick-a-Pic v1, so it is evaluated only on the **{len(rows)} selected users absent from v1 entirely** (PREREG §6; conditions (i)–(iii) hold: ≥ 40 users; the precomputed PickScore features join by `ranking_id` and match locally computed PickScore features (cosine 1.00000 on 60 judgments, `pks_check.py`); the logit scale `exp(4.59375)` = 98.864 was read from the model file). "
     "(pks) = `σ(a_p · (PS0 − PS1) + b_p)` with `(a_p, b_p)` fit by Platt on the same calibration users as (f). It uses no per-user information, so it is the same at every n. The other predictors are shown on the **same users**.", "",
     "| n past picks | predictor | Brier | ECE | accuracy |", "|---:|---|---:|---:|---:|"]
for n in NS:
    for i, p in enumerate(["z", "pos", "f", "g0", "g", "pks"]):
        if p == "pks": b, e, a = pk["brier"], pk["ece"], pk["acc"]
        else: b, e, a = col(p, "brier", n), col(p, "ece", n), col(p, "acc", n)
        L.append(f"| {n if i == 0 else ''} | {LABEL[p]} | {fmt(b.mean())} | {fmt(e.mean())} | {fmt(a.mean())} |")
L += ["", "Paired differences on this subset (per-user difference, averaged; 95% bootstrap CI over these users; negative = first is better):", "",
      "| n | ΔBrier (pks − f) | ΔBrier (g − f) | ΔBrier (g − pks) |", "|---:|---|---|---|"]
for n in NS:
    L.append(f"| {n} | {ci(boot_ci(pk['brier'] - col('f', 'brier', n), idx), 5)} | {ci(boot_ci(col('g', 'brier', n) - col('f', 'brier', n), idx), 5)} | {ci(boot_ci(col('g', 'brier', n) - pk['brier'], idx), 5)} |")
open(out_md, "w").write("\n".join(L) + "\n")
json.dump(rows, open(out_md + ".json", "w"))
print(f"wrote {out_md} ({len(rows)} users)")
