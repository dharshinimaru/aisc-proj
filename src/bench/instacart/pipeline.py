"""bench5: parallel generation of test stacks, cross-fit pooled fits, per-user (g) fits. Used by dev.py (dev users) and run_test.py (test users)."""
import multiprocessing as mp, os, time
import numpy as np
from features import *
from models import *

G = {}

def init(split):
    ctx = Ctx(); users, groups = load_users(split)
    G.update(ctx=ctx, users=users, groups=groups, split=split)

def _pack(i):
    u = G["users"].iloc[i]; return u, UserPack(G["ctx"], G["groups"][int(u.user_id)])

def _gen_user(i):
    u, up = _pack(i); out = {}
    for n in NS:
        evs, rows = user_events(G["ctx"], up, int(u.W0), n, "test"); out[n] = (evs, stack(rows))
    return out

def _pmap(fn, n, procs=16, chunk=8):
    ctx = mp.get_context("fork")
    with ctx.Pool(procs) as pool:
        return list(pool.imap(fn, range(n), chunksize=chunk))

def cat(stacks):
    return {k: np.concatenate([s[k] for s in stacks]) if len(stacks) else None for k in stacks[0]}

def gen_test(split, log=print):
    """Test stacks per checkpoint n over all users of `split`: S[n] (arrays) and meta[n] (user_idx, t, aisle, truth)."""
    init(split); t0 = time.time()
    res = _pmap(_gen_user, len(G["users"]))
    S, M = {}, {}
    for n in NS:
        S[n] = cat([r[n][1] for r in res])
        M[n] = np.array([(i, t, a, q) for i, r in enumerate(res) for (t, a, q) in r[n][0]], dtype=np.int64).reshape(-1, 4)
    log(f"gen_test[{split}] {len(G['users'])} users, events per n: {[len(S[n]['y']) for n in NS]}, {time.time()-t0:.0f}s")
    return S, M

def fit_pooled(S, M, users, l2=1e-4, log=print):
    """w[(n, fold)] fitted on the test-window events of the users in the OTHER folds."""
    W = {}
    for n in NS:
        f_ev = users.fold.values[M[n][:, 0]]
        for f in sorted(users.fold.unique()):
            tr = f_ev != f
            Str = {k: v[tr] for k, v in S[n].items()}
            W[(n, int(f))] = fit_g0(Str, l2)
        log(f"  pooled fits n={n} done")
    return W

def _g_user(i):
    u, up = _pack(i); ctx, W, plan = G["ctx"], G["W"], G["plan"]; f = int(u.fold); out = {}
    for n in NS:
        evs, rows = user_events(ctx, up, int(u.W0), n, "test"); St = stack(rows); w = W[(n, f)]
        combos = plan[n]
        if n == 0 or len(St["y"]) == 0:
            P = pred_g0(St, w); out[n] = [(P if G["return_P"] else (brier(P, St["y"]), logloss(P, St["y"])))] * len(combos); continue
        _, trows = user_events(ctx, up, int(u.W0), n, "train"); Str = stack(trows)
        s_off = score_g0(Str, w) if len(Str["y"]) else None
        res = []
        for (te, ts) in combos:
            v = fit_user(Str, s_off, tau_vec(te, ts)) if len(Str["y"]) else np.zeros(DZ)
            P = pred_g(St, w, v)
            res.append(P.astype(np.float32) if G["return_P"] else (brier(P, St["y"]), logloss(P, St["y"])))
        out[n] = res
    return out

def run_g(split, W, plan, return_P, log=print):
    """plan[n] = list of (tau_emb2, tau_sc2). Returns per-user results list (ordered as users)."""
    init(split); G.update(W=W, plan=plan, return_P=return_P); t0 = time.time()
    res = _pmap(_g_user, len(G["users"]), chunk=4)
    log(f"run_g[{split}] {time.time()-t0:.0f}s")
    return res
