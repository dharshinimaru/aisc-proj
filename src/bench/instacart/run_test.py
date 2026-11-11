"""bench5 step 4: run (p, last, e, g0, g) on ALL test users with the frozen settings (data/bench5/frozen.json).
usage: python -I run_test.py  -> data/bench5/cache/test/n{n}.npz"""
import sys, os, json, pickle
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from pipeline import *
FZ = json.load(open(f"{ROOT}/data/bench5/frozen.json")); CD = f"{CACHE}/test"; os.makedirs(CD, exist_ok=True)

S, M = gen_test("test")
users = G["users"]
for n in NS: S[n].pop("Z")
W = fit_pooled(S, M, users, FZ["g0_l2"])
pickle.dump(W, open(f"{CD}/W.pkl", "wb"))
plan = {n: ([tuple(FZ["g_tau2"][str(n)])] if n else [(0.01, 0.1)]) for n in NS}
res = run_g("test", W, plan, True)
for n in NS:
    s = S[n]; f_ev = users.fold.values[M[n][:, 0]]
    P_g0 = np.zeros((len(f_ev), K + 1))
    for f in range(10):
        m = f_ev == f; P_g0[m] = pred_g0({k: v[m] for k, v in s.items()}, W[(n, f)])
    P_g = np.concatenate([r[n][0] for r in res]); assert P_g.shape == P_g0.shape
    lam = FZ["last_lambda"].get(str(n), 0.0); al = FZ["e_alpha"].get(str(n), 1.0)
    np.savez(f"{CD}/n{n}.npz", meta=M[n], y=s["y"], nc=s["nc"], p=pred_p(s).astype(np.float32), last=pred_last(s, lam).astype(np.float32),
             e=pred_e(s, al).astype(np.float32), g0=P_g0.astype(np.float32), g=P_g.astype(np.float32))
    print(f"n={n}: {len(f_ev)} decisions saved")
