"""bench5 DEV-only development: baselines' smoothing, (g0) fit check, (g) hyperparameter grid. Reads only DEV users' labels.
usage: python -I dev.py <gen|base|g0|g>"""
import sys, pickle, json, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from pipeline import *
CD = f"{CACHE}/dev"; os.makedirs(CD, exist_ok=True)
step = sys.argv[1]
users = None

def load():
    global users
    S, M = pickle.load(open(f"{CD}/S.pkl", "rb")); users = load_users("dev")[0]; return S, M

if step == "gen":
    S, M = gen_test("dev"); pickle.dump((S, M), open(f"{CD}/S.pkl", "wb"), protocol=4)
    for n in NS:
        y = S[n]["y"]; print(f"n={n}: dev decisions {len(y)}, truth=other {np.mean(y == K):.3f}, mean #cands {S[n]['nc'].mean():.1f}")

if step == "base":
    S, M = load()
    for n in NS:
        s = S[n]; y = s["y"]
        out = {"p": brier(pred_p(s), y).mean()}
        out["last"] = {lam: round(brier(pred_last(s, lam), y).mean(), 4) for lam in (0.1, 0.3, 0.5, 0.7, 0.9)}
        out["e"] = {a: round(brier(pred_e(s, a), y).mean(), 4) for a in (0.25, 0.5, 1, 2, 4, 8)}
        print(n, out)

if step == "g0":
    S, M = load(); l2 = float(sys.argv[2]) if len(sys.argv) > 2 else 1e-4
    W = fit_pooled(S, M, users, l2); pickle.dump(W, open(f"{CD}/W_{l2}.pkl", "wb"))
    for n in NS:
        f_ev = users.fold.values[M[n][:, 0]]; P = np.zeros((len(f_ev), K + 1))
        for f in range(5):
            m = f_ev == f; P[m] = pred_g0({k: v[m] for k, v in S[n].items()}, W[(n, f)])
        y = S[n]["y"]; print(f"n={n} g0 brier {brier(P,y).mean():.4f} logloss {logloss(P,y).mean():.4f} top1 {top1(P,y).mean():.4f}")
    print("w (n=30, fold0):", dict(zip(FEATS, np.round(W[(30, 0)], 2))))

if step == "g":
    S, M = load(); l2 = float(sys.argv[2]) if len(sys.argv) > 2 else 1e-4
    W = pickle.load(open(f"{CD}/W_{l2}.pkl", "rb"))
    grid = [(a, b) for a in (1e-3, 0.01, 0.03, 0.1) for b in (0.01, 0.03, 0.1, 0.3)]
    if os.environ.get("GRID") == "diag": grid = [(1e-6, 1e-6)] + [(x, 1e-6) for x in (0.01, 0.03, 0.1, 0.3)] + [(1e-6, x) for x in (0.01, 0.03, 0.1, 0.3)]
    plan = {n: grid for n in NS}
    res = run_g("dev", W, plan, False)
    out = {}
    for n in NS:
        y = S[n]["y"]; u_idx = M[n][:, 0]
        for j, g in enumerate(grid):
            b = np.concatenate([r[n][j][0] for r in res]); out[(n, g)] = b.mean()
        P = pred_g0
    pickle.dump(out, open(f"{CD}/grid_{l2}.pkl", "wb"))
    if os.environ.get('GRID') == 'diag':
        for n in NS[1:]: print(n, [(round(out[(n, g)], 4), g) for g in grid])
    for n in NS[1:]:
        best = sorted(((v, g) for (nn, g), v in out.items() if nn == n))[:4]
        print(n, [(round(v, 4), g) for v, g in best])
