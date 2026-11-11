"""Numerical core of the Pick-a-Pic benchmark (see data/bench2/PREREG.md). Pure NumPy/SciPy, no I/O."""
import numpy as np
from scipy.optimize import minimize

EPS = 1e-12

def sigmoid(z):
    return 0.5 * (1.0 + np.tanh(0.5 * z))

def logloss(p, y):
    p = np.clip(p, EPS, 1 - EPS)
    return float(-(y * np.log(p) + (1 - y) * np.log(1 - p)).mean())

# ── metrics (per user, on the test window) ─────────────────────────────

def brier(p, y):
    return float(((p - y) ** 2).mean())

def accuracy(p, y):
    """Predict image 0 if p > 0.5; p == 0.5 counts as half right."""
    hit = np.where(p > 0.5, y == 1, np.where(p < 0.5, y == 0, 0.5))
    return float(np.mean(hit))

def ece(p, y, bins=10):
    b = np.minimum((np.clip(p, 0, 1) * bins).astype(int), bins - 1)
    n = len(p); tot = 0.0
    for k in range(bins):
        m = b == k
        if m.any():
            tot += m.sum() / n * abs(p[m].mean() - y[m].mean())
    return float(tot)

# ── bootstrap over users ───────────────────────────────────────────────

def boot_indices(n_users, n_boot=10000, seed=1):
    """The same resamples are used for every statistic."""
    return np.random.default_rng(seed).integers(0, n_users, size=(n_boot, n_users))

def boot_ci(per_user, idx, alpha=0.05):
    """Mean of a per-user statistic with a percentile bootstrap interval, resampling users."""
    v = np.asarray(per_user, dtype=float)
    means = v[idx].mean(axis=1)
    lo, hi = np.percentile(means, [100 * alpha / 2, 100 * (1 - alpha / 2)])
    return float(v.mean()), float(lo), float(hi)

def slope_per_doubling(deltas, ns):
    """deltas: (users, len(ns)) per-user ΔBrier at each n. OLS slope on log2(n) per user (vectorised)."""
    x = np.log2(np.asarray(ns, dtype=float)); x = x - x.mean()
    return (np.asarray(deltas) * x).sum(axis=1) / (x ** 2).sum()

# ── logistic building blocks ───────────────────────────────────────────

def fit_v(Z, offset, y, tau2, v0=None, maxiter=200):
    """MAP of a per-user vector: minimise  Σ log(1+exp(-(2y-1)(offset+Zv))) + |v|²/(2τ²)  (L-BFGS-B, analytic gradient).
    Returns (v, converged)."""
    n, d = Z.shape
    if n == 0:
        return np.zeros(d), True
    sgn = 2.0 * y - 1.0
    def f(v):
        m = sgn * (offset + Z @ v)
        loss = np.logaddexp(0.0, -m).sum() + v @ v / (2 * tau2)
        g = Z.T @ (-sgn * sigmoid(-m)) + v / tau2
        return loss, g
    r = minimize(f, np.zeros(d) if v0 is None else v0, jac=True, method="L-BFGS-B", options={"maxiter": maxiter})
    return r.x, bool(r.success)

def fit_ab(score, y, offset=None, a0=1.0, b0=0.0, iters=50, ridge=1e-6):
    """Unregularised 2-parameter logistic  logit p = a·score + b + offset  by Newton's method."""
    off = np.zeros_like(score) if offset is None else offset
    a, b = a0, b0
    for _ in range(iters):
        p = sigmoid(a * score + b + off)
        r = y - p; w = p * (1 - p)
        g = np.array([(r * score).sum(), r.sum()])
        H = np.array([[(w * score * score).sum() + ridge, (w * score).sum()], [(w * score).sum(), w.sum() + ridge]])
        step = np.linalg.solve(H, g)
        a, b = a + step[0], b + step[1]
        if np.abs(step).max() < 1e-9:
            break
    return float(a), float(b)

def fit_eb(users, a0, b0, tau2_grid, rounds=4, l2l_fit=70, l2l_score=(70, 120)):
    """Empirical-Bayes fit of the hierarchical model  logit p = a·s_f + b + v_u·z,  v_u ~ N(0, τ²I)  on calibration users.
    users: list of dicts with 'Z' (n, d), 's' (n,), 'y' (n,)  (each user's judgments in chronological order).
    For every τ² in the grid: `rounds` rounds of alternating MAP ((v_u | a, b) then (a, b | v_u)); τ² is then scored by
    learning-to-learn log-loss (v fit on the first `l2l_fit` judgments, scored on judgments l2l_score[0]..l2l_score[1]).
    Returns dict(a, b, tau2, scores={τ²: loss}, nonconverged)."""
    scores, fits, nonconv = {}, {}, 0
    for tau2 in tau2_grid:
        a, b = a0, b0
        for _ in range(rounds):
            offs = []
            for u in users:
                v, ok = fit_v(u["Z"], a * u["s"] + b, u["y"], tau2)
                nonconv += (not ok)
                offs.append(u["Z"] @ v)
            a, b = fit_ab(np.concatenate([u["s"] for u in users]), np.concatenate([u["y"] for u in users]), np.concatenate(offs), a, b)
        losses = []
        for u in users:
            lo, hi = l2l_score
            if len(u["y"]) < hi:
                continue
            v, ok = fit_v(u["Z"][:l2l_fit], a * u["s"][:l2l_fit] + b, u["y"][:l2l_fit], tau2)
            nonconv += (not ok)
            p = sigmoid(a * u["s"][lo:hi] + b + u["Z"][lo:hi] @ v)
            losses.append(logloss(p, u["y"][lo:hi]))
        scores[tau2] = float(np.mean(losses))
        fits[tau2] = (a, b)
    best = min(scores, key=scores.get)
    return {"a": fits[best][0], "b": fits[best][1], "tau2": best, "scores": scores, "nonconverged": nonconv}
