"""
Stage 2 (PREREG sections 3-5): fit the pooled and personal predictors fold by fold and evaluate every selected user.

usage: python -I run.py <feat_dir> <meta.parquet> <out.json> [--folds 0,1,...] [--max-users-per-fold N]   (the latter two are for tests only)
"""
import json, os, platform, sys, time, warnings
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
warnings.simplefilter("ignore")
import numpy as np
import pyarrow.parquet as pq
import sklearn, scipy
from sklearn.linear_model import LogisticRegression
from sklearn.model_selection import GroupKFold
from pap_core import *

feat_dir, meta_path, out_path = sys.argv[1:4]
only_folds = [int(x) for x in sys.argv[sys.argv.index("--folds") + 1].split(",")] if "--folds" in sys.argv else None
cap_users = int(sys.argv[sys.argv.index("--max-users-per-fold") + 1]) if "--max-users-per-fold" in sys.argv else None

# ── constants fixed by the pre-registration ─────────────────────────────
SEED_FOLDS, N_FOLDS = 20261110, 10
HIST, T = 250, 50                       # first 250 judgments; test window = judgments 201-250
NS = [0, 10, 25, 50, 100, 200]
C_GRID = [0.0003, 0.003, 0.03, 0.3]
TAU2_GRID = [1e-4, 3e-4, 1e-3, 3e-3, 1e-2, 3e-2, 1e-1]
MIN_C_USER, C_USER_CAP, C_USER_FRAC, CV_SUBSAMPLE = 120, 300, 0.20, 150_000
PREDICTORS = ["z", "pos", "f", "g0", "g"]

T0 = time.time(); timing = {}
def stage(name, t): timing[name] = timing.get(name, 0.0) + (time.time() - t)

# ── load and order ───────────────────────────────────────────────────────
t = time.time()
rid, uid, ts, y = (np.load(os.path.join(feat_dir, f"{k}.npy")) for k in ("rid", "uid", "ts", "y"))
d_src = np.load(os.path.join(feat_dir, "d.npy"), mmap_mode="r")      # 2.7 GB, file-backed (not copied into RAM)
s = np.load(os.path.join(feat_dir, "s.npy"))
order = np.lexsort((rid, ts, uid))
rid, uid, ts, y, s = rid[order], uid[order], ts[order], y[order], s[order]   # small arrays; sorted row i is d_src[order[i]]

def d_rows(rows):
    """float32 copy of d for the given sorted-row indices (slice or index array)."""
    return np.asarray(d_src[order[rows]], dtype=np.float32)

def d_std(idx, chunk=50_000):
    """Per-dimension standard deviation over rows idx, accumulated in chunks (float64 sums; no large copies)."""
    n = len(idx); sm = np.zeros(768); sq = np.zeros(768)
    for a in range(0, n, chunk):
        blk = d_rows(idx[a:a + chunk]).astype(np.float64); sm += blk.sum(0); sq += (blk ** 2).sum(0)
    mu = sm / n
    return np.sqrt(np.maximum(sq / n - mu ** 2, 0.0))
users, starts, counts = np.unique(uid, return_index=True, return_counts=True)
start_of = dict(zip(users.tolist(), starts.tolist())); count_of = dict(zip(users.tolist(), counts.tolist()))
meta = pq.read_table(meta_path, columns=["ranking_id", "user_id", "is_tie"]).to_pandas()
meta = meta[~meta.is_tie].drop_duplicates("ranking_id")
mc = meta.groupby("user_id").size()
eligible_meta = set(mc[mc >= 250].index.tolist())
selected = sorted(u for u in eligible_meta if count_of.get(u, 0) >= HIST)
dropped_users = len(eligible_meta) - len(selected)
print(f"rows {len(rid)}, users {len(users)}; selected {len(selected)} (metadata-eligible {len(eligible_meta)}, lost to missing embeddings {dropped_users})", flush=True)
perm = np.random.default_rng(SEED_FOLDS).permutation(np.array(selected))
fold_of = {int(u): i % N_FOLDS for i, u in enumerate(perm)}
stage("load", t)

def user_rows(u, n=None):
    a = start_of[u]; return slice(a, a + (count_of[u] if n is None else n))

results, fold_diag = [], []
pred_store = {"user": [], "fold": [], "rids": [], "y_test": [], "preds": []}   # output-only: per-judgment test predictions, for robustness analyses
for k in range(N_FOLDS):
    if only_folds is not None and k not in only_folds: continue
    tf = time.time()
    held = sorted(u for u in selected if fold_of[u] == k)
    if cap_users: held = held[:cap_users]
    held_set = set(held)
    # training users: everyone except this fold's selected users
    train_users = np.array([u for u in users.tolist() if u not in held_set])
    cands = np.array([u for u in train_users.tolist() if count_of[u] >= MIN_C_USER])
    n_c = min(C_USER_CAP, int(round(C_USER_FRAC * len(cands))))
    cal = np.random.default_rng(1000 + k).choice(np.sort(cands), n_c, replace=False)
    cal_set = set(cal.tolist())
    is_base = ~np.isin(uid, np.array(list(held_set | cal_set)))
    print(f"[fold {k}] held-out users {len(held)}, training users {len(train_users)}, calibration users {len(cal)}, base rows {int(is_base.sum())}", flush=True)

    t = time.time()
    idx_base = np.flatnonzero(is_base)
    sd = d_std(idx_base); sd[sd == 0] = 1.0
    ss = float(s[is_base].std(dtype=np.float64)) or 1.0
    sd32, ss32 = sd.astype(np.float32), np.float32(ss)
    def feats(rows, chunk=50_000):  # standardised x = [d/sd, s/ss] (no centring), float32 to keep memory bounded
        X = np.empty((len(rows), 769), dtype=np.float32)
        for a in range(0, len(rows), chunk):
            r = rows[a:a + chunk]; X[a:a + len(r), :768] = d_rows(r) / sd32; X[a:a + len(r), 768] = s[r] / ss32
        return X
    # choose C by 3-fold user-grouped CV on a seeded subsample
    sub = np.random.default_rng(2000 + k).choice(idx_base, min(CV_SUBSAMPLE, len(idx_base)), replace=False)
    Xs, ysub, gs = feats(sub), y[sub], uid[sub]
    cv = {c: [] for c in C_GRID}
    for tr, te in GroupKFold(n_splits=3).split(Xs, ysub, gs):
        for c in C_GRID:
            m = LogisticRegression(C=c, max_iter=300).fit(Xs[tr], ysub[tr])
            cv[c].append(logloss(m.predict_proba(Xs[te])[:, 1], ysub[te].astype(float)))
    cv_loss = {c: float(np.mean(v)) for c, v in cv.items()}
    best_c = min(cv_loss, key=cv_loss.get)
    del Xs
    stage("choose_C", t); t = time.time()
    Xb = feats(idx_base)
    clf = LogisticRegression(C=best_c, max_iter=300).fit(Xb, y[idx_base])
    w, c0 = clf.coef_[0].astype(np.float64), float(clf.intercept_[0]); n_iter = int(clf.n_iter_[0])
    del Xb
    stage("fit_pooled", t); t = time.time()

    def user_block(u, n=HIST):
        r = user_rows(u, n); Z = d_rows(r).astype(np.float64) / sd; sx = s[r].astype(np.float64) / ss
        sf = Z @ w[:768] + sx * w[768] + c0
        return {"Z": Z, "s": sf, "y": y[r].astype(np.float64)}
    cal_users = [user_block(int(u)) for u in cal]
    a_f, b_f = fit_ab(np.concatenate([u["s"] for u in cal_users]), np.concatenate([u["y"] for u in cal_users]))
    stage("platt", t); t = time.time()
    eb = fit_eb(cal_users, a_f, b_f, TAU2_GRID)
    a_g, b_g, tau2 = eb["a"], eb["b"], eb["tau2"]
    stage("empirical_bayes", t); t = time.time()
    print(f"[fold {k}] C={best_c} (cv {cv_loss}) pooled iters {n_iter}; Platt a={a_f:.3f} b={b_f:.3f}; EB tau2={tau2} a_g={a_g:.3f} b_g={b_g:.3f}; EB nonconverged {eb['nonconverged']}", flush=True)

    nonconv_users = 0
    for u in held:
        blk = user_block(u)
        sf, Zu, yu = blk["s"], blk["Z"], blk["y"]
        te = slice(HIST - T, HIST)                       # judgments 201-250
        yt = yu[te]; res = {"user": int(u), "fold": k, "n": {}}
        p_f = sigmoid(a_f * sf[te] + b_f); p_g0 = sigmoid(a_g * sf[te] + b_g)
        per_n_preds = []
        for n in NS:
            past = slice(HIST - T - n, HIST - T)         # the n judgments immediately before the test window
            if n == 0: p_g = p_g0
            else:
                v, ok = fit_v(Zu[past], a_g * sf[past] + b_g, yu[past], tau2); nonconv_users += (not ok)
                p_g = sigmoid(a_g * sf[te] + b_g + Zu[te] @ v)
            kpos = float(yu[past].sum()) if n else 0.0
            preds = {"z": np.full(T, 0.5), "pos": np.full(T, (kpos + 1) / (n + 2)), "f": p_f, "g0": p_g0, "g": p_g}
            res["n"][str(n)] = {name: {"brier": brier(p, yt), "ece": ece(p, yt), "acc": accuracy(p, yt)} for name, p in preds.items()}
            per_n_preds.append(np.stack([preds[name] for name in PREDICTORS]).astype(np.float32))
        results.append(res)
        pred_store["user"].append(u); pred_store["fold"].append(k); pred_store["rids"].append(rid[user_rows(u, HIST)]); pred_store["y_test"].append(yt.astype(np.uint8))
        pred_store["preds"].append(np.stack(per_n_preds))
    stage("evaluate", t)
    fold_diag.append({"fold": k, "held_users": len(held), "train_users": int(len(train_users)), "calibration_users": int(len(cal)), "base_rows": int(is_base.sum()),
                      "best_C": best_c, "cv_logloss": cv_loss, "pooled_iterations": n_iter, "a_f": a_f, "b_f": b_f, "a_g": a_g, "b_g": b_g, "tau2": tau2,
                      "tau2_l2l_scores": {str(k2): v for k2, v in eb["scores"].items()}, "eb_nonconverged_fits": eb["nonconverged"],
                      "personal_fit_nonconverged": nonconv_users, "seconds": time.time() - tf,
                      "calibration_user_ids": [int(x) for x in cal], "held_user_ids": [int(x) for x in held]})
    json.dump({"results": results, "folds": fold_diag}, open(out_path + ".partial", "w"))
    print(f"[fold {k}] done in {time.time()-tf:.0f}s ({len(results)} users so far)", flush=True)

out = {
    "config": {"seed_folds": SEED_FOLDS, "n_folds": N_FOLDS, "hist": HIST, "test_window": T, "ns": NS, "c_grid": C_GRID, "tau2_grid": TAU2_GRID,
               "min_cal_user": MIN_C_USER, "cal_user_cap": C_USER_CAP, "cal_user_frac": C_USER_FRAC, "cv_subsample": CV_SUBSAMPLE},
    "selected_users": len(selected), "metadata_eligible_users": len(eligible_meta), "users_lost_to_missing_embeddings": dropped_users,
    "results": results, "folds": fold_diag, "timing_seconds": timing, "total_seconds": time.time() - T0,
    "environment": {"python": platform.python_version(), "numpy": np.__version__, "scipy": scipy.__version__, "sklearn": sklearn.__version__,
                    "machine": platform.machine(), "platform": platform.platform()},
}
json.dump(out, open(out_path, "w"))
np.savez_compressed(out_path + ".preds.npz", users=np.array(pred_store["user"]), folds=np.array(pred_store["fold"]), rids=np.stack(pred_store["rids"]), y_test=np.stack(pred_store["y_test"]),
                    preds=np.stack(pred_store["preds"]), predictors=np.array(PREDICTORS), ns=np.array(NS))
print(f"wrote {out_path}: {len(results)} users in {time.time()-T0:.0f}s", flush=True)
