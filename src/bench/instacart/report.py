"""bench5: metrics, bootstrap, verdicts, report. usage: python -I report.py  -> data/bench5/{results.json,report.md}
Appends data/bench5/narrative.md (hand-written: deviations, what it means) if present."""
import sys, os, json, glob
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np, pandas as pd
from scipy.optimize import minimize
from features import K, NS, CACHE, ROOT, load_users
from models import valid_mask, onehot, brier, logloss, top1, conf, ece, softmax
import llm as L

B = f"{ROOT}/data/bench5"; CD = f"{CACHE}/test"
users = pd.read_parquet(f"{CACHE}/users.parquet"); users = users[users.split == "test"].sort_values("user_id").reset_index(drop=True)
PRED = ["p", "last", "e", "g0", "g"]
D = {n: np.load(f"{CD}/n{n}.npz") for n in NS}

def per_user(v, uidx, nu): c = np.bincount(uidx, minlength=nu); return np.bincount(uidx, weights=v, minlength=nu) / np.maximum(c, 1), c
def per_user_ece(c, hit, uidx, nu, bins=10):
    b = np.minimum((c * bins).astype(int), bins - 1); key = uidx * bins + b; cnt = np.bincount(key, minlength=nu * bins).reshape(nu, bins)
    sc = np.bincount(key, weights=c, minlength=nu * bins).reshape(nu, bins); sh = np.bincount(key, weights=hit, minlength=nu * bins).reshape(nu, bins)
    return np.abs(sc - sh).sum(1) / np.maximum(cnt.sum(1), 1)
def metrics(P, y, uidx, nu):
    Pf = P.astype(np.float64); br, ll, tp, cf = brier(Pf, y), logloss(Pf, y), top1(Pf, y), conf(Pf)
    out = {}
    for k, v in (("brier", br), ("logloss", ll), ("top1", tp)): out[k], cnt = per_user(v, uidx, nu)
    out["ece_user"] = per_user_ece(cf, tp, uidx, nu); out["ece_pooled"] = ece(cf, tp); out["cnt"] = cnt
    return out
IDX = np.random.default_rng(1)
def boot(v, idx): m = v[idx].mean(1); return float(v.mean()), float(np.percentile(m, 2.5)), float(np.percentile(m, 97.5))
def fmt(t, d=4): return f"{t[0]:+.{d}f} [{t[1]:+.{d}f}, {t[2]:+.{d}f}]"
def verdict(t): return "YES" if (t[0] < 0 and t[2] < 0) else "NO"

# ── full test set ─────────────────────────────────────────────────────────
nu = len(users); has = np.bincount(D[NS[0]]["meta"][:, 0], minlength=nu) > 0
R = {n: {} for n in NS}; OTHER = {}
for n in NS:
    d = D[n]; uidx = d["meta"][:, 0]; OTHER[n] = float((d["y"] == K).mean())
    for p in PRED: R[n][p] = metrics(d[p], d["y"], uidx, nu)
keep = np.where(has)[0]; nk = len(keep); bidx = IDX.integers(0, nk, size=(10000, nk))
def delta(a, b, n, key="brier", sel=keep, bi=bidx): return boot((R[n][a][key] - R[n][b][key])[sel], bi)

# ── LLM sample ────────────────────────────────────────────────────────────
est = json.load(open(f"{L.LC}/estimate.json")); sample_users = est["users"]; Dl = L.data(); fold_of = {s["user_id"]: s["fold"] for s in Dl["sample"]}
uid2idx = {int(u): i for i, u in enumerate(users.user_id)}
LL = {}; recs_all = []; failed = 0
for n in NS:
    d = D[n]; meta = d["meta"]; rows = {}
    for i, (ui, t, a, q) in enumerate(meta): rows.setdefault(int(ui), []).append(i)
    ridx, PL = [], []
    for u in sample_users:
        ui = uid2idx[u]
        if ui not in rows: continue
        decs = L.decisions(u, n); assert len(decs) == len(rows[ui])
        for j, dec in enumerate(decs):
            r = rows[ui][j]; assert d["y"][r] == dec[3] and meta[r][1] == dec[0]
            body = L.build(u, n, dec); import hashlib
            rec = json.load(open(f"{L.RESP}/{hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()}.json")); recs_all.append(rec)
            nc = len(dec[2]); p = np.zeros(K + 1)
            if rec["failed"]: p[:nc] = 1.0; p[K] = 1.0; p /= p.sum(); failed += 1
            else: pr = np.array(rec["p"]); p[:nc] = pr[:nc]; p[K] = pr[nc]
            ridx.append(r); PL.append(p)
    LL[n] = (np.array(ridx), np.array(PL))
def cal_fit(logs, y, m, extra_other, init):
    """q ∝ exp(Σ_j c_j * logs_j [+ b*other]); minimise log loss."""
    def f(c):
        z = sum(c[j] * logs[j] for j in range(len(logs)));
        if extra_other: z = z + c[-1] * np.eye(K + 1)[K][None, :]
        P = softmax(z, m); return -np.log(np.clip(P[np.arange(len(y)), y], 1e-12, 1)).mean()
    return minimize(f, init, method="Nelder-Mead", options={"xatol": 1e-4, "fatol": 1e-8, "maxiter": 400}).x
def apply(c, logs, m, extra_other):
    z = sum(c[j] * logs[j] for j in range(len(logs)))
    if extra_other: z = z + c[-1] * np.eye(K + 1)[K][None, :]
    return softmax(z, m)
S = {}; CAL = {}
for n in NS:
    ridx, PL = LL[n]; d = D[n]; y = d["y"][ridx]; m = valid_mask(d["nc"][ridx]); uidx = d["meta"][ridx, 0]
    folds = users.fold.values[uidx]; logL = np.log(np.maximum(PL, 1e-4)); logG = np.log(np.maximum(d["g"][ridx].astype(np.float64), 1e-6))
    Pc = np.zeros_like(PL); Ps = np.zeros_like(PL); cals = []
    for f in range(10):
        tr, te = folds != f, folds == f
        if not te.any(): continue
        c = cal_fit([logL[tr]], y[tr], m[tr], True, np.array([1.0, 0.0])); cals.append(c.tolist())
        Pc[te] = apply(c, [logL[te]], m[te], True)
        Lc = np.log(np.maximum(apply(c, [logL[tr]], m[tr], True), 1e-6)); s = cal_fit([logG[tr], Lc], y[tr], m[tr], False, np.array([1.0, 0.5]))
        Ps[te] = apply(s, [logG[te], np.log(np.maximum(Pc[te], 1e-6))], m[te], False)
    CAL[n] = cals
    sel_u = np.array(sorted(set(uidx)))
    S[n] = {"L": PL, "Lcal": Pc, "S": Ps, "y": y, "uidx": uidx, "ridx": ridx}
nsu = len({int(u) for n in NS for u in S[n]["uidx"]}); su = np.array(sorted({int(u) for u in S[NS[0]]["uidx"]})); sb = np.random.default_rng(1).integers(0, len(su), size=(10000, len(su)))
SM = {n: {} for n in NS}
for n in NS:
    s = S[n]; d = D[n]; r = s["ridx"]
    for nm, P in (("p", d["p"][r]), ("last", d["last"][r]), ("e", d["e"][r]), ("g0", d["g0"][r]), ("g", d["g"][r]), ("L", s["L"]), ("Lcal", s["Lcal"]), ("S", s["S"])):
        SM[n][nm] = metrics(P, s["y"], s["uidx"], nu)
def sdelta(a, b, n, key="brier"): return boot((SM[n][a][key] - SM[n][b][key])[su], sb)

# ── tables ────────────────────────────────────────────────────────────────
out = []; W = out.append; res = {"n_users_test": int(nk), "n_users_sample": int(len(su)), "other_rate": OTHER, "llm_failed": failed}
W("# bench5 report: which product will they buy? (Instacart, personal model vs pooled, habit and frontier LLM)\n")
V = {}
for n in NS: V[n] = {"V1": delta("g", "g0", n), "V2": delta("g", "e", n), "V3": sdelta("g", "Lcal", n)}
W("## Verdicts (n = 30, 95% user-bootstrap interval excludes 0)\n")
W(f"* **V1 PERSONAL MATTERS** (Δ Brier g − g0 < 0, all {nk:,} test users with ≥ 1 decision): **{verdict(V[30]['V1'])}**, Δ = {fmt(V[30]['V1'])}")
W(f"* **V2 BEATS HABIT** (Δ Brier g − e < 0, all test users): **{verdict(V[30]['V2'])}**, Δ = {fmt(V[30]['V2'])}")
W(f"* **V3 BEATS FRONTIER** (Δ Brier g − L+cal < 0, LLM sample of {len(su)} users): **{verdict(V[30]['V3'])}**, Δ = {fmt(V[30]['V3'])}\n")
W("## ΔBrier at every checkpoint (negative = first model better; mean [95% CI])\n")
W("| n | V1 g − g0 | V2 g − e | V3 g − L+cal (sample) |\n|---|---|---|---|")
for n in NS: W(f"| {n} | {fmt(V[n]['V1'])} | {fmt(V[n]['V2'])} | {fmt(V[n]['V3'])} |")
dl = np.stack([(R[n]["g"]["brier"] - R[n]["g0"]["brier"]) for n in (3, 10, 30)], 1)[keep]; x = np.log2([3, 10, 30]); x = x - x.mean()
sl = (dl * x).sum(1) / (x ** 2).sum(); slope = boot(sl, bidx)
W(f"\nWidening slope of (g − g0) per doubling of n (OLS on log2 n over n = 3, 10, 30, per user): **{fmt(slope, 5)}** (negative = the personal gain grows with history).\n")
res["verdicts"] = {n: {k: list(v) for k, v in V[n].items()} for n in NS}; res["slope_g_g0"] = list(slope)
W(f"## Decision set\n\nTest users with ≥ 1 decision: {nk:,} of {nu:,}. Decisions per checkpoint: {len(D[30]['y']):,}. Truth = \"other\" rate (test): "
  + ", ".join(f"n={n}: {OTHER[n]:.3f}" for n in NS) + ".\n")
it = pd.read_parquet(f"{CACHE}/items.parquet"); tu = set(users.user_id); w = it[it.in_window & it.user_id.isin(tu)]
g = w.groupby(["user_id", "pos", "aisle_id"]).size(); o2 = (w.groupby(["user_id", "pos"]).aisle_id.agg(lambda s: s.duplicated().any())).mean()
W(f"(order, aisle) groups in test windows: {len(g):,}; excluded (2+ items): {int((g > 1).sum()):,} ({(g > 1).mean():.3f}); window orders with ≥ 1 such aisle: {o2:.3f}.\n")
res["groups"] = {"groups": int(len(g)), "excluded": int((g > 1).sum()), "orders_with_multi": float(o2)}
W("## Full test set: all predictors (mean over users; 95% CI on the user mean of Brier)\n")
W("| n | predictor | Brier | 95% CI | log loss | top-1 | ECE pooled | ECE per-user mean |\n|---|---|---|---|---|---|---|---|")
for n in NS:
    for p in PRED:
        r = R[n][p]; bt = boot(r["brier"][keep], bidx)
        W(f"| {n} | {p} | {bt[0]:.4f} | [{bt[1]:.4f}, {bt[2]:.4f}] | {r['logloss'][keep].mean():.4f} | {r['top1'][keep].mean():.4f} | {r['ece_pooled']:.4f} | {r['ece_user'][keep].mean():.4f} |")
res["full"] = {n: {p: {"brier": float(R[n][p]["brier"][keep].mean()), "logloss": float(R[n][p]["logloss"][keep].mean()), "top1": float(R[n][p]["top1"][keep].mean()),
                       "ece_pooled": R[n][p]["ece_pooled"], "ece_user": float(R[n][p]["ece_user"][keep].mean())} for p in PRED} for n in NS}
W("\n### Paired ΔBrier among baselines (full test set)\n\n| n | e − p | last − e | g0 − e |\n|---|---|---|---|")
for n in NS: W(f"| {n} | {fmt(delta('e','p',n))} | {fmt(delta('last','e',n))} | {fmt(delta('g0','e',n))} |")
W("\n### Users on each side of 0, ΔBrier(g − g0) and (g − e), and per-fold means (n = 30)\n")
for a, b in (("g", "g0"), ("g", "e")):
    dd = (R[30][a]["brier"] - R[30][b]["brier"])[keep]; W(f"* {a} − {b}: {int((dd < 0).sum()):,} users better, {int((dd > 0).sum()):,} worse, {int((dd == 0).sum()):,} equal")
fo = users.fold.values[keep]
W("* per-fold mean of g − g0: " + ", ".join(f"{(R[30]['g']['brier'] - R[30]['g0']['brier'])[keep][fo == f].mean():+.4f}" for f in range(10)))
W("* per-fold mean of g − e: " + ", ".join(f"{(R[30]['g']['brier'] - R[30]['e']['brier'])[keep][fo == f].mean():+.4f}" for f in range(10)))
W(f"\n## LLM sample ({len(su)} users from {len(sample_users)} kept after the cost cut; {sum(len(S[n]['y']) for n in NS):,} decisions over 4 checkpoints)\n")
W("| n | predictor | Brier | 95% CI | log loss | top-1 | ECE pooled |\n|---|---|---|---|---|---|---|")
for n in NS:
    for p in ("p", "last", "e", "g0", "g", "L", "Lcal", "S"):
        r = SM[n][p]; bt = boot(r["brier"][su], sb)
        W(f"| {n} | {p if p not in ('Lcal',) else 'L+cal'}{' (exploratory)' if p == 'S' else ''} | {bt[0]:.4f} | [{bt[1]:.4f}, {bt[2]:.4f}] | {r['logloss'][su].mean():.4f} | {r['top1'][su].mean():.4f} | {r['ece_pooled']:.4f} |")
W("\n### Paired ΔBrier on the sample (mean [95% CI])\n\n| n | g − L+cal | g − L | L+cal − e | L+cal − g0 | S − g | g − e | g − g0 |\n|---|---|---|---|---|---|---|---|")
for n in NS: W(f"| {n} | " + " | ".join(fmt(sdelta(a, b, n)) for a, b in (("g", "Lcal"), ("g", "L"), ("Lcal", "e"), ("Lcal", "g0"), ("S", "g"), ("g", "e"), ("g", "g0"))) + " |")
W("\nFitted calibration (a = temperature on log p, b = bias on the \"other\" slot), per checkpoint, mean over the 10 cross-fit folds: " + "; ".join(f"n={n}: a={np.mean([c[0] for c in CAL[n]]):.2f}, b={np.mean([c[1] for c in CAL[n]]):.2f}" for n in NS) + ".\n")
res["sample"] = {n: {p: float(SM[n][p]["brier"][su].mean()) for p in SM[n]} for n in NS}
# ── cost / latency ────────────────────────────────────────────────────────
W("## Cost and latency per decision\n")
rc = pd.DataFrame(recs_all); fails = int(rc.failed.sum())
W(f"LLM records: {len(rc):,} calls; failed parses after retry (uniform fallback): {fails}; calls retried: {int((rc.attempts > 1).sum())}.\n")
W("| n | mean USD / decision | first (cache-writing) call USD | cached call USD | latency p50 s (cached) | p99 s (cached) | p50 s (first) | p99 s (first) | output tokens (mean) |\n|---|---|---|---|---|---|---|---|---|")
cost = {}
for n in NS:
    r = rc[rc.n == n]; f, c = r[r["first"]], r[~r["first"]]
    W(f"| {n} | ${r.usd.mean():.5f} | ${f.usd.mean():.5f} | ${c.usd.mean():.5f} | {c.latency.median():.2f} | {c.latency.quantile(.99):.2f} | {f.latency.median():.2f} | {f.latency.quantile(.99):.2f} | {r.usage.apply(lambda u: u['out']).mean():.0f} |")
    cost[n] = float(r.usd.mean())
tot = float(rc.usd.sum()); W(f"\nTotal LLM spend on the run (from logged usage, includes the 3 smoke-test calls): ${tot:.2f} (cap $40; estimate for the kept users was ${est['estimate_kept']:.2f}).\n")
res["cost"] = {"usd_per_decision": cost, "total": tot}
if os.path.exists(f"{B}/timing.json"):
    T = json.load(open(f"{B}/timing.json")); W("(g): $0 API cost. Single-thread CPU on this machine (Apple M-series), 200 random test users per row:\n")
    W("| n | per-user history features ms | per-user fit ms (p99) | score one decision ms (p99, incl. feature build) | training events / user |\n|---|---|---|---|---|")
    for n in ("3", "10", "30"):
        t = T[n]; W(f"| {n} | {t['history_features_ms_per_user']:.1f} | {t['fit_ms_per_user']:.1f} ({t['fit_ms_p99']:.1f}) | {t['score_ms_per_decision']:.2f} ({t['score_ms_p99']:.2f}) | {t['train_events_per_user']:.0f} |")
    s = T["size"]; W(f"\nSize of (g): pooled weights {s['pooled_w_floats']} floats per (n, fold); per-user state {s['user_vector_floats']} floats ({s['user_vector_bytes']} bytes); shared tables: PCA-16 product embeddings {s['pca16_table_bytes']/1e6:.1f} MB, 384-d {s['emb384_table_bytes']/1e6:.0f} MB; {s['note']}. Embedding lookup is precomputed; network time is not included.\n")
    res["timing"] = T
if os.path.exists(f"{B}/narrative.md"): W(open(f"{B}/narrative.md").read())
open(f"{B}/report.md", "w").write("\n".join(out) + "\n"); json.dump(res, open(f"{B}/results.json", "w"), indent=1, default=float)
print("\n".join(out[:30]))
