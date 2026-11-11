"""bench5: predictors (p, last, e, g0, g) and metrics. Pure NumPy/SciPy. See data/bench5/PREREG.md."""
import numpy as np
from scipy.optimize import minimize
from features import K, F, DZ, D_EMB

NEG = -1e9

def valid_mask(nc):
    m = np.arange(K + 1)[None, :] < nc[:, None]; m[:, K] = True; return m

def softmax(logits, mask):
    z = np.where(mask, logits, NEG); z = z - z.max(1, keepdims=True); e = np.exp(z) * mask
    return e / e.sum(1, keepdims=True)

def onehot(y):
    o = np.zeros((len(y), K + 1)); o[np.arange(len(y)), y] = 1.0; return o

# ── metrics (per decision, over the valid options) ─────────────────────
def brier(P, y): return ((P - onehot(y)) ** 2).sum(1)
def logloss(P, y): return -np.log(np.clip(P[np.arange(len(y)), y], 1e-12, 1.0))
def top1(P, y): return (P.argmax(1) == y).astype(float)
def conf(P): return P.max(1)
def ece(c, hit, bins=10):
    b = np.minimum((np.clip(c, 0, 1) * bins).astype(int), bins - 1); tot = 0.0; n = len(c)
    for k in range(bins):
        m = b == k
        if m.any(): tot += m.sum() / n * abs(c[m].mean() - hit[m].mean())
    return float(tot)

# ── baselines ──────────────────────────────────────────────────────────
def pred_p(S):
    m = valid_mask(S["nc"]); P = S["p"] * m; return P / P.sum(1, keepdims=True)

def pred_last(S, lam):
    P = pred_p(S); isl = S["X"][:, :, 3] > 0.5; has = isl.any(1)
    L = isl.astype(float)
    return np.where(has[:, None], lam * L + (1 - lam) * P, P)

def pred_e(S, alpha):
    P = pred_p(S); C = S["cnt"]; N = C.sum(1, keepdims=True)
    return (C + alpha * P) / (N + alpha)

# ── pooled conditional logit (g0) ──────────────────────────────────────
def fit_g0(S, l2=1e-4, maxiter=150):
    X = S["X"]; N = len(X); m = valid_mask(S["nc"]); Y = onehot(S["y"]); X2 = X.reshape(-1, F)
    def f(w):
        lg = (X2 @ w.astype(np.float32)).reshape(N, K + 1).astype(np.float64)
        P = softmax(lg, m); ll = -np.log(np.clip(P[np.arange(N), S["y"]], 1e-12, 1)).mean() + 0.5 * l2 * w @ w
        R = ((P - Y) * m).astype(np.float32)
        g = np.einsum("nk,nkf->f", R, X, optimize=True).astype(np.float64) / N + l2 * w
        return ll, g
    r = minimize(f, np.zeros(F), jac=True, method="L-BFGS-B", options={"maxiter": maxiter})
    return r.x

def score_g0(S, w):
    return (S["X"].reshape(-1, F) @ w.astype(np.float32)).reshape(len(S["X"]), K + 1).astype(np.float64)

def pred_g0(S, w): return softmax(score_g0(S, w), valid_mask(S["nc"]))

# ── per-user preference parameters (g) ─────────────────────────────────
def tau_vec(tau_emb2, tau_sc2):
    t = np.empty(DZ); t[:D_EMB] = np.sqrt(tau_emb2); t[D_EMB:] = np.sqrt(tau_sc2); return t

def fit_user(Strain, s_off, tvec, maxiter=100):
    """MAP of u (v = tvec*u, u ~ N(0, I)) given the user's training events; s_off = pooled score (g0) of those events. Returns v."""
    if len(Strain["y"]) == 0: return np.zeros(DZ)
    m = valid_mask(Strain["nc"]); Z = Strain["Z"].astype(np.float64); Y = onehot(Strain["y"]); y = Strain["y"]; N = len(y)
    def f(u):
        lg = s_off + Z @ (tvec * u); P = softmax(lg, m)
        ll = -np.log(np.clip(P[np.arange(N), y], 1e-12, 1)).sum() + 0.5 * u @ u
        g = tvec * np.einsum("nk,nkd->d", (P - Y) * m, Z) + u
        return ll, g
    r = minimize(f, np.zeros(DZ), jac=True, method="L-BFGS-B", options={"maxiter": maxiter})
    return tvec * r.x

def pred_g(Stest, w, v):
    return softmax(score_g0(Stest, w) + Stest["Z"].astype(np.float64) @ v, valid_mask(Stest["nc"]))
