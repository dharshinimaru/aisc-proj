"""bench3: scoring, calibration (cross-fit), bootstrap, verdict (PREREG section 9) and data/bench3/report.md.
usage: python -I b3_report.py     (reads the response cache written by b3_llm.py; makes no API call)"""
import glob, json, os, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from pap_core import brier, accuracy, ece, boot_indices, boot_ci, fit_ab, fit_v, sigmoid
ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".."))
B3, CACHE, B2 = f"{ROOT}/data/bench3", f"{ROOT}/data/bench3/cache", f"{ROOT}/data/bench2"
NS, NS2, T = [0, 10, 50], [0, 10, 25, 50, 100, 200], 50
sample = json.load(open(f"{B3}/sample.json")); est = json.load(open(f"{CACHE}/estimate.json"))
users = est["users"]; fold = np.array([sample["fold"][str(u)] for u in users])
logit = lambda p: np.log(p / (1 - p))

# ── bench2 predictions (g, f, z, pos), with the PREREG section 3 equality check ──
z = np.load(f"{B2}/cache/results_rerun.json.preds.npz")
pu = {int(u): k for k, u in enumerate(z["users"])}; names = list(z["predictors"])
reg = {r["user"]: r for r in json.load(open(f"{B2}/results.json"))["results"]}
maxdiff = 0.0; Y = np.zeros((len(users), T)); PRED = {k: np.zeros((len(users), len(NS), T)) for k in names}
for a, u in enumerate(users):
    k = pu[u]; Y[a] = z["y_test"][k]
    for b, n in enumerate(NS):
        for nm in names:
            p = z["preds"][k][NS2.index(n)][names.index(nm)].astype(float); PRED[nm][a, b] = p
            maxdiff = max(maxdiff, abs(brier(p, Y[a]) - reg[u]["n"][str(n)][nm]["brier"]))
# ── (L) from the response cache ──
recs = {}
for f in glob.glob(f"{CACHE}/resp/*.json"):
    r = json.load(open(f)); recs[(r["user"], r["n"], r["i"])] = r
missing = [(u, n, i) for u in users for n in NS for i in range(T) if (u, n, i) not in recs]
n_dup = 0
if missing:   # identical prompts share one response-cache entry (one answer per prompt): resolve those keys by prompt hash
    import hashlib; sys.argv = [sys.argv[0], "none"]; import b3_llm
    for (u, n, i) in missing:
        pth = f"{CACHE}/resp/{hashlib.sha256(json.dumps(b3_llm.build(u, n, i), sort_keys=True).encode()).hexdigest()}.json"
        if os.path.exists(pth): recs[(u, n, i)] = dict(json.load(open(pth)), user=u, n=n, i=i, dup=True); n_dup += 1
    missing = [k for k in missing if k not in recs]
if missing: print(f"WARNING: {len(missing)} (user, n, item) missing from the cache")
PL = np.full((len(users), len(NS), T), 0.5); FAIL = np.zeros((len(users), len(NS), T), bool)
for a, u in enumerate(users):
    for b, n in enumerate(NS):
        for i in range(T):
            r = recs.get((u, n, i))
            if r is None: FAIL[a, b, i] = True
            else: PL[a, b, i] = r["p"]; FAIL[a, b, i] = r["failed"]
# ── cross-fit calibration, per n, fit on other folds ──
def crossfit(X, y):
    """X: (users, T, k) features, y: (users, T). Logistic regression fit on users in other folds. Returns calibrated p (users, T)."""
    out = np.zeros(y.shape)
    for k in np.unique(fold):
        tr, te = fold != k, fold == k
        out[te] = fit_lr(X[tr].reshape(-1, X.shape[2]), y[tr].ravel(), X[te])
    return out
def fit_lr(X, y, Xte, iters=50):
    A = np.c_[X, np.ones(len(X))]; w = np.zeros(A.shape[1])
    for _ in range(iters):
        p = sigmoid(A @ w); g = A.T @ (p - y) + 1e-6 * w; H = (A * (p * (1 - p))[:, None]).T @ A + 1e-6 * np.eye(len(w))
        step = np.linalg.solve(H, g); w -= step
        if np.abs(step).max() < 1e-9: break
    return sigmoid(np.c_[Xte.reshape(-1, X.shape[1]), np.ones(Xte.shape[0] * Xte.shape[1])] @ w).reshape(Xte.shape[0], Xte.shape[1])
LC = np.zeros_like(PL); GL = np.zeros_like(PL)
for b in range(len(NS)):
    LC[:, b] = crossfit(logit(PL[:, b])[:, :, None], Y)
    g = np.clip(PRED["g"][:, b], 1e-4, 1 - 1e-4)
    GL[:, b] = crossfit(np.stack([logit(g), logit(np.clip(LC[:, b], 1e-4, 1 - 1e-4))], axis=2), Y)
PRED.update({"L": PL, "L+cal": LC, "g+L": GL})

def metric(pred, fn, mask=None):
    return np.array([[fn(pred[a, b], Y[a]) for b in range(len(NS))] for a in range(len(users))])
def masked(pred, fn, keep):
    out = np.zeros((len(users), len(NS)))
    for a in range(len(users)):
        for b in range(len(NS)):
            m = keep[a, b]; out[a, b] = fn(pred[a, b][m], Y[a][m]) if m.any() else np.nan
    return out
idx = boot_indices(len(users))
order = ["z", "pos", "f", "g", "L", "L+cal", "g+L"]
M = {nm: {"brier": metric(PRED[nm], brier), "acc": metric(PRED[nm], accuracy), "ece": metric(PRED[nm], ece)} for nm in order}
def ci(v, d=4): m, lo, hi = boot_ci(v, idx); return f"{m:+.{d}f} [{lo:+.{d}f}, {hi:+.{d}f}]"
def delta(a, b, met, n): return M[a][met][:, NS.index(n)] - M[b][met][:, NS.index(n)]
L = ["# Pick-a-Pic bench3: personal taste model (g) vs a frontier vision LLM with the user's history in context", ""]
d50 = delta("g", "L+cal", "brier", 50); m50, lo50, hi50 = boot_ci(d50, idx)
beats = bool(m50 < 0 and hi50 < 0)
verdict = ("TASTE MODEL BEATS FRONTIER" if beats else "TASTE MODEL DOES NOT BEAT FRONTIER")
L += [f"## Verdict (pre-registered, `data/bench3/PREREG.md` section 9): **{verdict}**", "",
      f"At n = 50: ΔBrier(g − L+cal) = {m50:+.4f}, 95% user-bootstrap CI [{lo50:+.4f}, {hi50:+.4f}] ({int((d50<0).sum())} of {len(users)} users favour (g), {int((d50>0).sum())} favour (L+cal)). "
      f"Rule: mean < 0 and CI upper bound < 0. {'Both hold.' if beats else ('The interval includes 0.' if hi50 >= 0 and lo50 <= 0 else ('The sign is positive: the LLM is better.' if m50 > 0 else 'Mean < 0 but the upper bound is not < 0.'))}", ""]
L += [f"{len(users)} users ({est['users'] == sample['users'] and 'full sample, no cut' or 'cut by the pre-registered rule'}), 50 test items each, checkpoints n = 0, 10, 50; bootstrap over users, 10,000 resamples, seed 1.", "",
      "## Learning-curve table (means over users)", "", "| predictor | " + " | ".join(f"Brier n={n} | acc n={n} | ECE n={n}" for n in NS) + " |", "|---|" + "---|" * (3 * len(NS))]
lab = {"z": "(z) 0.5", "pos": "(pos) own side rate", "f": "(f) pooled", "g": "(g) personal", "L": "(L) LLM raw", "L+cal": "(L+cal) LLM + pooled Platt", "g+L": "(g+L) stack, exploratory"}
for nm in order:
    L.append(f"| {lab[nm]} | " + " | ".join(f"{M[nm]['brier'][:, b].mean():.4f} | {M[nm]['acc'][:, b].mean():.3f} | {M[nm]['ece'][:, b].mean():.3f}" for b in range(len(NS))) + " |")
L += ["", "## Paired differences, mean [95% CI] (negative = first is better for Brier and ECE; positive = first is better for accuracy)", "",
      "| comparison | metric | " + " | ".join(f"n={n}" for n in NS) + " |", "|---|---|" + "---|" * len(NS)]
for a, b in (("g", "L+cal"), ("g", "L"), ("g", "f"), ("L+cal", "f"), ("g+L", "L+cal"), ("g+L", "g")):
    for met in ("brier", "ece", "acc"):
        L.append(f"| {a} − {b} | {met} | " + " | ".join(ci(delta(a, b, met, n), 4 if met != "acc" else 3) for n in NS) + " |")
# pooled ECE and per-fold
L += ["", "## Pooled ECE (all items of the checkpoint together, secondary)", "", "| predictor | " + " | ".join(f"n={n}" for n in NS) + " |", "|---|" + "---|" * len(NS)]
for nm in ("f", "g", "L", "L+cal"):
    L.append(f"| {lab[nm]} | " + " | ".join(f"{ece(PRED[nm][:, b].ravel(), Y.ravel()):.3f}" for b in range(len(NS))) + " |")
L += ["", "## ΔBrier(g − L+cal) by fold (n = 50, 6 users per fold)", "", "| fold | " + " | ".join(str(k) for k in range(10)) + " |", "|---|" + "---|" * 10,
      "| mean | " + " | ".join(f"{d50[fold == k].mean():+.3f}" for k in range(10)) + " |"]
# failures and sensitivity
nf = FAIL.sum(axis=(0, 2)); L += ["", "## LLM response failures and sensitivity", "",
      f"{n_dup} (user, n, item) keys share an identical prompt with another item and reuse its single stored answer (pre-registered one answer per prompt); they are scored, not failures. Items imputed to p = 0.5 (unparseable, refusal or max_tokens after one retry; or missing): " + ", ".join(f"n={n}: {int(nf[b])}/{len(users)*T}" for b, n in enumerate(NS)) + ".", ""]
if FAIL.any():
    keep = ~FAIL; Lx = ["| (g) − (L+cal) Brier, failed items dropped from both | " + " | ".join(
        f"{np.nanmean(masked(PRED['g'], brier, keep)[:, b] - masked(PRED['L+cal'], brier, keep)[:, b]):+.4f}" for b in range(len(NS))) + " |"]
    L += ["| | " + " | ".join(f"n={n}" for n in NS) + " |", "|---|" + "---|" * len(NS)] + Lx
# cost and latency
L += ["", "## Cost and latency per decision", "", "### (L) frontier LLM, measured from logged usage (list prices, PREREG section 5)", "",
      "| n | calls | $/decision mean | first call $ | cached call $ | latency p50 (cached) | p99 (cached) | p50 (first) | p99 (first) | mean cache-read tok | mean uncached input tok |", "|---|---|---|---|---|---|---|---|---|---|---|"]
tot_usd = 0.0
for n in NS:
    R = [r for (u, nn, i), r in recs.items() if nn == n and u in users and not r.get('dup')]; tot_usd += sum(r["usd"] for r in R)
    fi = [r for r in R if r["first"]]; ca = [r for r in R if not r["first"]]
    pc = lambda rs, q: f"{np.percentile([r['latency'] for r in rs], q):.2f}s" if rs else "-"
    L.append(f"| {n} | {len(R)} | ${np.mean([r['usd'] for r in R]):.5f} | ${np.mean([r['usd'] for r in fi]):.5f} | ${np.mean([r['usd'] for r in ca]):.5f} | {pc(ca,50)} | {pc(ca,99)} | {pc(fi,50)} | {pc(fi,99)} | {np.mean([r['usage']['cr'] for r in R]):.0f} | {np.mean([r['usage']['input'] for r in R]):.0f} |")
L += ["", f"Total actual LLM spend for the {sum(1 for r in recs.values() if not r.get('dup'))} distinct API responses of this report: **${tot_usd:.2f}** (cap $40.00). Pre-registered pre-run estimate from real thumbnail sizes: full sample ${est['estimate_full']:.2f} (x1.25 margin ${est['estimate_full']*1.25:.2f}), kept-user estimate ${est['estimate_kept']:.2f}.",
      "Latency is the API wall-clock of the call that produced each response (responses are stored; reruns do not re-measure).", ""]
# (g) latency
sys.path.insert(0, ROOT)
feat = f"{B2}/cache/feat"
rid_, uid_, ts_ = (np.load(f"{feat}/{k}.npy") for k in ("rid", "uid", "ts")); order_ = np.lexsort((rid_, ts_, uid_))
d_src = np.load(f"{feat}/d.npy", mmap_mode="r"); uids_sorted = uid_[order_]
R2 = json.load(open(f"{B2}/cache/results_rerun.json")); fdiag = {f["fold"]: f for f in R2["folds"]}
lat = {n: [] for n in NS}; s0 = {}
rows = {}
for u in users[:20]:
    a = np.searchsorted(uids_sorted, u); rows[u] = np.asarray(d_src[order_[a:a + 250]], dtype=np.float64)
sd = np.concatenate(list(rows.values())).std(0); sd[sd == 0] = 1
for u in users[:20]:
    Zu = rows[u] / sd; yu = np.array([_ for _ in Y[0]]) if False else None
    fd = fdiag[sample["fold"][str(u)]]; yv = (np.random.default_rng(u).random(250) < 0.5).astype(float)   # synthetic labels: timing only
    for n in NS:
        if n == 0: lat[n].append((0.0, 0.0)); continue
        t = time.perf_counter(); v, _ = fit_v(Zu[200 - n:200], np.full(n, fd["b_g"]), yv[200 - n:200], fd["tau2"]); t1 = time.perf_counter() - t
        t = time.perf_counter(); _p = sigmoid(fd["b_g"] + Zu[200] @ v); t2 = time.perf_counter() - t
        lat[n].append((t1, t2))
L += ["### (g) personal model: $0 API cost; measured CPU latency on this machine (Apple M5 Pro), 20 sample users, timing only (synthetic labels, offset = b_g; see PREREG section 5)", "",
      "| n | fit v_u: p50 / p99 | score one item: p50 | per-decision, amortised over 50 items |", "|---|---|---|---|"]
for n in NS:
    f1 = np.array([x[0] for x in lat[n]]) * 1e3; f2 = np.array([x[1] for x in lat[n]]) * 1e3
    L.append(f"| {n} | {np.percentile(f1,50):.1f} / {np.percentile(f1,99):.1f} ms | {np.percentile(f2,50):.3f} ms | {np.percentile(f1,50)/50 + np.percentile(f2,50):.2f} ms |")
L += ["", "Excluded for both sides: for (g), computing the CLIP embeddings of the two images (precomputed in the benchmark; an extra production step) and any network hop.", "",
      "## Checks and notes", "",
      f"* bench2 rerun predictions vs registered `results.json`: maximum |ΔBrier| over {len(users)} users x {len(NS)} n x {len(names)} predictors = {maxdiff:.2e} (PREREG requires ≤ 1e-6).",
      "* (g) and (f) are the bench2 fits, not refit. (L+cal) and (g+L) are cross-fit by fold on the 60-user sample (54 users, 2,700 items per fit).",
      "* Limitations are as in PREREG section 8: small sample (wide intervals), (g) has pooled training on ~850k judgments that (L) does not, (L) sees 256-px thumbnails, ~14% of test items share an image with the history, possible training-data contamination.", ""]
dev = f"{B3}/deviations.md"
L += ["## Deviations from the pre-registration", "", open(dev).read().strip() if os.path.exists(dev) else "None recorded.", ""]
open(f"{B3}/report.md", "w").write("\n".join(L)); json.dump({"verdict": verdict, "d50": [m50, lo50, hi50]}, open(f"{B3}/results.json", "w"))
print(verdict, f"{m50:+.4f} [{lo50:+.4f}, {hi50:+.4f}]")
