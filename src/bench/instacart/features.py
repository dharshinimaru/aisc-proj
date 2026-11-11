"""bench5: candidate generation and features for the "which product?" choice task (see data/bench5/PREREG.md).

An event = (user, order position t, aisle a) where the user bought exactly one product from a in that order. Options = up to 20 candidates
(the user's products in a within the context orders, most frequent first, filled with the aisle's most popular products) + "other".
Context orders for a TEST event at checkpoint n = the n orders immediately before the window (static); for a TRAIN event (an event inside
that block, used only to fit the per-user parameters of (g)) = the orders of the block before it.
"""
import os
import numpy as np, pandas as pd

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".."))
CACHE = f"{ROOT}/data/bench5/cache"
K = 20                     # candidates; slot K is "other"
NS = [0, 3, 10, 30]
T_WIN = 5
# candidate columns 0..10, "other" columns 11..16
FEATS = ["in_hist", "freq", "log_cnt", "is_last", "recency", "log_days", "log_pop", "sim_aisle", "sim_all", "is_fill", "inv_rank",
         "o_is_other", "o_log_distinct", "o_aisle_rate", "o_has_hist", "o_cov20", "o_log_overflow"]
F = len(FEATS)
D_EMB = 16
# per-user parameter features (g), columns of Z: PCA16 embedding of the option (NOT-yet-bought options only: taste for new products),
# then scalars in_hist, freq, is_other
D_SC = 3
DZ = D_EMB + D_SC

class Ctx:
    """Shared read-only tables."""
    def __init__(self):
        p = pd.read_parquet(f"{CACHE}/products.parquet")
        self.pop = np.zeros(p.product_id.max() + 1, np.float64); self.pop[p.product_id.values] = p["pop"].values
        self.aisle_of = np.zeros(p.product_id.max() + 1, np.int32); self.aisle_of[p.product_id.values] = p.aisle_id.values
        e = np.load(f"{CACHE}/emb.npz")
        self.emb = np.zeros((len(self.pop), e["emb"].shape[1]), np.float32); self.emb[e["pid"]] = e["emb"]
        self.pca = np.zeros((len(self.pop), D_EMB), np.float32); self.pca[e["pid"]] = e["pca16"]
        self.aisle_pop_list, self.aisle_total, self.aisle_nprod, self.cov20 = {}, {}, {}, {}
        for a, g in p.groupby("aisle_id"):
            g = g.sort_values(["pop", "product_id"], ascending=[False, True])
            self.aisle_pop_list[a] = g.product_id.values[:K + 40]
            self.aisle_total[a] = float(g["pop"].sum()); self.aisle_nprod[a] = len(g)
            self.cov20[a] = float(g["pop"].values[:K].sum() / max(1.0, g["pop"].sum()))

class UserPack:
    """Per-user arrays: order-aligned cumulative embedding sums, per-aisle row tables."""
    def __init__(self, ctx, df):
        self.pos = df.pos.values; self.pid = df.product_id.values; self.aisle = df.aisle_id.values; self.addo = df.add_to_cart_order.values
        npos = int(self.pos.max()) + 1
        self.day = np.zeros(npos); self.day[self.pos] = df.day.values
        es = np.zeros((npos, ctx.emb.shape[1]), np.float32); np.add.at(es, self.pos, ctx.emb[self.pid])
        self.cs = np.vstack([np.zeros((1, es.shape[1]), np.float32), np.cumsum(es, 0)])
        self.by_aisle = {}
        for a in np.unique(self.aisle):
            m = self.aisle == a; self.by_aisle[a] = (self.pos[m], self.pid[m], self.addo[m])

def single_events(up, lo, hi):
    """(t, aisle, truth_pid) for single-item (order, aisle) groups with lo <= t < hi."""
    m = (up.pos >= lo) & (up.pos < hi)
    if not m.any(): return []
    key = up.pos[m].astype(np.int64) * 1000 + up.aisle[m]
    u, idx, cnt = np.unique(key, return_index=True, return_counts=True)
    sel = idx[cnt == 1]
    return [(int(up.pos[m][i]), int(up.aisle[m][i]), int(up.pid[m][i])) for i in sel]

def event(ctx, up, c0, end, t, a, truth, excl=-1):
    """One event. Returns (X[K+1,F] float32, pvec[K+1], cnt[K+1], ncand, y, Z[K+1,DZ]). y = index of truth (K slot if 'other')."""
    m = end - c0 - (1 if excl >= 0 else 0)   # context = orders [c0, end); the event's own order t is only used for its date
    ap = up.by_aisle.get(a)
    if ap is not None:
        lo, hi = np.searchsorted(ap[0], c0, "left"), np.searchsorted(ap[0], end, "left")
        rp, rq, ra = ap[0][lo:hi], ap[1][lo:hi], ap[2][lo:hi]
        if excl >= 0:
            k = rp != excl; rp, rq, ra = rp[k], rq[k], ra[k]
    else:
        rp = rq = ra = np.zeros(0, np.int64)
    n_rows = len(rq)
    if n_rows:
        upid, inv, cnt = np.unique(rq, return_inverse=True, return_counts=True)
        lastpos = np.full(len(upid), -1); np.maximum.at(lastpos, inv, rp)
        order = np.lexsort((upid, -lastpos, -cnt))
        upid, cnt, lastpos = upid[order], cnt[order], lastpos[order]
        mx = rp.max(); sel = rp == mx; last_pid = rq[sel][np.argmax(ra[sel])]
        n_orders_aisle = len(np.unique(rp))
    else:
        upid = cnt = lastpos = np.zeros(0, np.int64); last_pid = -1; n_orders_aisle = 0
    n_distinct = len(upid)
    top, topcnt, toplast = upid[:K], cnt[:K], lastpos[:K]
    overflow = int(cnt[K:].sum()) if n_distinct > K else 0
    cands = list(top)
    if len(cands) < K:
        have = set(top.tolist())
        for q in ctx.aisle_pop_list[a]:
            if q not in have:
                cands.append(int(q))
                if len(cands) == K: break
    cands = np.array(cands, np.int64); nc = len(cands)
    c_cnt = np.zeros(nc); c_cnt[:len(top)] = topcnt
    c_last = np.full(nc, -1.0); c_last[:len(top)] = toplast
    hist = c_cnt > 0
    D = up.day[t]
    X = np.zeros((K + 1, F), np.float32); Z = np.zeros((K + 1, DZ), np.float32)
    X[:nc, 0] = hist
    X[:nc, 1] = c_cnt / m if m else 0.0
    X[:nc, 2] = np.log1p(c_cnt)
    X[:nc, 3] = cands == last_pid
    gap = np.where(hist, (end - 1) - c_last, 0.0)
    X[:nc, 4] = np.where(hist, 1.0 / (1.0 + gap), 0.0)
    days = np.where(hist, D - up.day[np.maximum(c_last, 0).astype(np.int64)], 0.0)
    X[:nc, 5] = np.where(hist, np.log1p(days) / 6.0, 0.0)
    A, P = ctx.aisle_total[a], ctx.aisle_nprod[a]
    share = (ctx.pop[cands] + 1.0) / (A + P)
    X[:nc, 6] = np.log(share) / 5.0
    ce = ctx.emb[cands]
    if n_distinct:
        va = (ctx.emb[upid] * cnt[:, None]).sum(0); nv = np.linalg.norm(va)
        X[:nc, 7] = ce @ (va / nv) if nv > 0 else 0.0
    if m:
        vm = up.cs[end] - up.cs[c0] - ((up.cs[excl + 1] - up.cs[excl]) if excl >= 0 else 0); nv = np.linalg.norm(vm)
        X[:nc, 8] = ce @ (vm / nv) if nv > 0 else 0.0
    X[:nc, 9] = ~hist
    X[:nc, 10] = 1.0 / (1.0 + np.arange(nc))
    X[K, 11] = 1.0
    X[K, 12] = np.log1p(n_distinct)
    X[K, 13] = n_orders_aisle / m if m else 0.0
    X[K, 14] = float(n_distinct > 0)
    X[K, 15] = ctx.cov20[a]
    X[K, 16] = np.log1p(overflow)
    Z[:nc, :D_EMB] = ctx.pca[cands] * (~hist)[:, None]
    Z[:nc, D_EMB] = hist; Z[:nc, D_EMB + 1] = X[:nc, 1]; Z[K, D_EMB + 2] = 1.0
    pvec = np.zeros(K + 1); pvec[:nc] = share; pvec[K] = max(1e-3, 1.0 - share.sum())
    cvec = np.zeros(K + 1); cvec[:nc] = c_cnt; cvec[K] = overflow
    hit = np.where(cands == truth)[0]
    y = int(hit[0]) if len(hit) else K
    return X, pvec, cvec, nc, y, Z, cands

def user_events(ctx, up, W0, n, mode):
    """mode 'test': events of the 5 window orders, context = block [W0-n, W0).  mode 'train': events inside the block, context = block before the event."""
    c0 = W0 - n
    if mode == "test":
        evs = single_events(up, W0, W0 + T_WIN); return evs, [event(ctx, up, c0, W0, t, a, q) for (t, a, q) in evs]
    # TRAIN events (fit of the per-user parameters): leave-one-order-out inside the history block. Event order j is predicted from the
    # other n-1 block orders, dated as if it were the next order (the first window order's date); no window label is used.
    evs = single_events(up, c0, W0)
    return evs, [event(ctx, up, c0, W0, W0, a, q, excl=t) for (t, a, q) in evs]

def stack(rows):
    if not rows:
        return dict(X=np.zeros((0, K + 1, F), np.float32), p=np.zeros((0, K + 1)), cnt=np.zeros((0, K + 1)), nc=np.zeros(0, np.int8), y=np.zeros(0, np.int8), Z=np.zeros((0, K + 1, DZ), np.float32))
    return dict(X=np.stack([r[0] for r in rows]), p=np.stack([r[1] for r in rows]), cnt=np.stack([r[2] for r in rows]),
                nc=np.array([r[3] for r in rows], np.int8), y=np.array([r[4] for r in rows], np.int8), Z=np.stack([r[5] for r in rows]))

def load_users(split):
    users = pd.read_parquet(f"{CACHE}/users.parquet"); users = users[users.split == split].sort_values("user_id").reset_index(drop=True)
    items = pd.read_parquet(f"{CACHE}/items.parquet"); items = items[items.user_id.isin(set(users.user_id))]
    groups = {u: g for u, g in items.groupby("user_id")}
    return users, groups
