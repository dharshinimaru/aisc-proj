"""
Stage 3: tables, bootstrap intervals, the pre-registered verdict (PREREG section 8) and data/bench2/report.md.

usage: python -I report.py <results.json> <prep.json> <out.md> [--pks <pks.json>] [--deviations <file>]
"""
import json, os, subprocess, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from pap_core import boot_ci, boot_indices, slope_per_doubling

NS = [0, 10, 25, 50, 100, 200]
SLOPE_NS = [10, 25, 50, 100, 200]
VERDICT_NS = [50, 100, 200]
LABEL = {"z": "(z) coin flip 0.5", "pos": "(pos) user's own left/right bias", "f": "(f) pooled logistic + Platt",
         "g0": "(g0) pooled, per-user vector forced to 0", "g": "(g) personal: pooled + per-user vector", "pks": "(pks) PickScore + pooled Platt"}

def per_user(results, pred, metric, n):
    return np.array([r["n"][str(n)][pred][metric] for r in results])

def verdict(results, idx=None):
    """PERSONAL PASSES iff for each n in {50,100,200} mean ΔBrier(g−g0) < 0 with the 95% CI upper bound < 0, AND the widening
    slope (per doubling of n, per-user OLS on log2 n over n in {10,25,50,100,200}) has mean < 0 with CI upper bound < 0."""
    idx = boot_indices(len(results)) if idx is None else idx
    per_n = {}
    for n in VERDICT_NS:
        dlt = per_user(results, "g", "brier", n) - per_user(results, "g0", "brier", n)
        m, lo, hi = boot_ci(dlt, idx); per_n[n] = {"mean": m, "lo": lo, "hi": hi, "ok": bool(m < 0 and hi < 0)}
    deltas = np.stack([per_user(results, "g", "brier", n) - per_user(results, "g0", "brier", n) for n in SLOPE_NS], axis=1)
    sm, slo, shi = boot_ci(slope_per_doubling(deltas, SLOPE_NS), idx)
    widen = {"mean": sm, "lo": slo, "hi": shi, "ok": bool(sm < 0 and shi < 0)}
    return {"passes": bool(all(v["ok"] for v in per_n.values()) and widen["ok"]), "per_n": per_n, "widening": widen}

def fmt(x, d=4): return f"{x:.{d}f}"
def ci(t, d=4): return f"{fmt(t[0], d)} [{fmt(t[1], d)}, {fmt(t[2], d)}]"

def build(results_path, prep_path, out_path, pks_path=None, deviations_path=None, notes_path=None, robust_path=None):
    R = json.load(open(results_path)); P = json.load(open(prep_path))
    pk_path = os.path.join(os.path.dirname(prep_path), "pks_prep.json"); PK = json.load(open(pk_path)) if os.path.exists(pk_path) else None
    res = R["results"]; U = len(res); idx = boot_indices(U)
    v = verdict(res, idx)
    L = []
    L += ["# Pick-a-Pic: does personal beat pooled where taste should matter?", ""]
    L += [f"## Verdict (pre-registered): **PERSONAL {'PASSES' if v['passes'] else 'FAILS'}**", ""]
    L += [f"Rule (data/bench2/PREREG.md §8): for each n ∈ {{50, 100, 200}} mean ΔBrier(g−g0) < 0 with the 95% CI upper bound < 0, **and** the widening slope (per doubling of n) < 0 with its CI upper bound < 0.", ""]
    L += ["| check | result | ΔBrier(g−g0) mean [95% CI] | holds |", "|---|---|---|---|"]
    for n in VERDICT_NS:
        t = v["per_n"][n]; L.append(f"| n = {n} | ΔBrier(g−g0) < 0 and CI excludes 0 | {ci((t['mean'], t['lo'], t['hi']), 5)} | {'yes' if t['ok'] else 'no'} |")
    w = v["widening"]; L.append(f"| widening | slope per doubling of n < 0 and CI excludes 0 | {ci((w['mean'], w['lo'], w['hi']), 5)} | {'yes' if w['ok'] else 'no'} |")
    L += ["", f"{U} users evaluated (each with first 250 non-tie judgments; test window = judgments 201–250; checkpoints n = {', '.join(map(str, NS))}); 10 user-level folds; bootstrap over users, 10,000 resamples, seed 1.", ""]
    if notes_path and os.path.exists(notes_path):
        L += [open(notes_path).read().rstrip(), ""]

    L += ["## Learning curves (means over users; Brier is primary)", "", "| n past picks | predictor | Brier | ECE | accuracy |", "|---:|---|---:|---:|---:|"]
    for n in NS:
        for i, p in enumerate(["z", "pos", "f", "g0", "g"]):
            L.append(f"| {n if i == 0 else ''} | {LABEL[p]} | {fmt(per_user(res, p, 'brier', n).mean())} | {fmt(per_user(res, p, 'ece', n).mean())} | {fmt(per_user(res, p, 'acc', n).mean())} |")
    for a, b, title in [("g", "f", "(g) − (f): personal vs pooled"), ("g", "g0", "(g) − (g0): the per-user vector alone")]:
        L += ["", f"## Paired differences: {title}", "", "Per-user difference, averaged; 95% bootstrap CI over users. Negative = (g) better. Counts are users where (g) is better / worse on Brier.", "",
              "| n | ΔBrier [95% CI] | ΔECE [95% CI] | Δaccuracy [95% CI] | (g) better / worse |", "|---:|---|---|---|---:|"]
        for n in NS:
            db = per_user(res, a, "brier", n) - per_user(res, b, "brier", n)
            de = per_user(res, a, "ece", n) - per_user(res, b, "ece", n); da = per_user(res, a, "acc", n) - per_user(res, b, "acc", n)
            L.append(f"| {n} | {ci(boot_ci(db, idx), 5)} | {ci(boot_ci(de, idx), 5)} | {ci(boot_ci(da, idx), 5)} | {int((db < -1e-12).sum())} / {int((db > 1e-12).sum())} |")
    deltas = np.stack([per_user(res, "g", "brier", n) - per_user(res, "g0", "brier", n) for n in SLOPE_NS], axis=1)
    deltas_f = np.stack([per_user(res, "g", "brier", n) - per_user(res, "f", "brier", n) for n in SLOPE_NS], axis=1)
    L += ["", "## Widening test", "", "Per-user OLS slope of ΔBrier on log2(n) over n ∈ {10, 25, 50, 100, 200}; mean slope per doubling of n with 95% bootstrap CI. Negative = the personal advantage grows with n.", "",
          "| comparison | mean slope per doubling [95% CI] |", "|---|---|",
          f"| (g) − (g0) (verdict) | {ci(boot_ci(slope_per_doubling(deltas, SLOPE_NS), idx), 5)} |",
          f"| (g) − (f) (descriptive) | {ci(boot_ci(slope_per_doubling(deltas_f, SLOPE_NS), idx), 5)} |"]

    if pks_path and os.path.exists(pks_path):
        L += ["", open(pks_path).read().rstrip(), ""]
    else:
        L += ["", "## (pks) PickScore", "", "Not run: see the Deviations section.", ""]

    if robust_path and os.path.exists(robust_path):
        L += [open(robust_path).read().rstrip(), ""]
    folds = R["folds"]
    L += ["## Compute", "", f"No API calls. Wall-clock: **{R['total_seconds']/60:.1f} min** for the modelling stage (this file's `run.py`), plus data preparation {P['seconds']/60:.1f} min "
          f"(download and join of the precomputed CLIP embeddings)" + (f", plus {PK['seconds']/60:.1f} min for the PickScore score differences" if PK else "") + f". Per stage (summed over folds, seconds): " + ", ".join(f"{k} {v:.0f}" for k, v in R["timing_seconds"].items()) + ".",
          f"Hardware: Apple M5 Pro, ~25.8 GB RAM; modelling ran on CPU (NumPy {R['environment']['numpy']}, SciPy {R['environment']['scipy']}, scikit-learn {R['environment']['sklearn']}, Python {R['environment']['python']}).", ""]
    L += ["## Data and reproducibility", "",
          "* Source: mirror `liuhuohuo2/pick-a-pic-v2`, revision `f602d48e244a68f04e9bcb6ca2a9ed5bcb578576`, 674 shards (the official repo is inaccessible).",
          "* Metadata file: 1,001,352 rows; file SHA-256 `f7561d1cc053a2ff6679c3e958fd6b41d518787d7cfe8501062062f4d790a4d4`; content digest `f56474d4735e660700b972ab6fce53a6c8143ab823cb793491bcfdeea93f8cc8`; shard-list SHA-256 `ac30a67f4348221e4fda1a9edac6a7aa971e0704c83db09d2f62ca5b6a4fe837`.",
          "* Embeddings: `aniketr/pickapic-embeds` revision `5b38c5808fac0bc9641ba13121ca8a6313bb81c0`, `pickapic_v2-clip-l14.zip` (SHA-256 `a12acc89684f62967ab9848d3f33e9066f1c61961815aed82f1a877f79c945b4`); verified equal to locally computed OpenAI CLIP ViT-L/14 embeddings (cosine 1.00000 on 100 pairs).",
          f"* Joined feature table: {P['rows']:,} non-tie judgments from {P['users']:,} users ({100*P['coverage']:.2f}% of the {P['metadata_nontie_rows']:,} non-tie metadata rows had embeddings). "
          f"Selected users: {R['selected_users']} (metadata-eligible {R['metadata_eligible_users']}; lost to missing embeddings {R['users_lost_to_missing_embeddings']}).",
          f"* Seeds: folds {R['config']['seed_folds']}, calibration users 1000+fold, CV subsample 2000+fold, bootstrap 1. Analysis code commit: `{subprocess.run(['git','rev-parse','HEAD'], capture_output=True, text=True).stdout.strip() or 'unknown'}`.", ""]
    L += ["## Fold diagnostics", "", "| fold | held-out users | calibration users | chosen C | pooled iters | a_f | b_f | a_g | b_g | τ² | EB non-converged | personal-fit non-converged |", "|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for f in folds:
        L.append(f"| {f['fold']} | {f['held_users']} | {f['calibration_users']} | {f['best_C']} | {f['pooled_iterations']} | {fmt(f['a_f'],3)} | {fmt(f['b_f'],3)} | {fmt(f['a_g'],3)} | {fmt(f['b_g'],3)} | {f['tau2']} | {f['eb_nonconverged_fits']} | {f['personal_fit_nonconverged']} |")
    gmin, gmax = min(R["config"]["tau2_grid"]), max(R["config"]["tau2_grid"])
    edge = [f["fold"] for f in folds if f["tau2"] in (gmin, gmax)]
    cedge = [f["fold"] for f in folds if f["best_C"] in (min(R["config"]["c_grid"]), max(R["config"]["c_grid"]))]
    L += ["", f"τ² grid {R['config']['tau2_grid']}; folds whose chosen τ² sits on the grid boundary: {edge if edge else 'none'}.",
          f"C grid {R['config']['c_grid']}; folds whose chosen C sits on the grid boundary: {cedge if cedge else 'none'} (a boundary choice means the pre-registered grid did not bracket the optimum; the grid was not changed).", ""]
    L += ["## Deviations and clarifications", ""]
    L += open(deviations_path).read().splitlines() if deviations_path and os.path.exists(deviations_path) else ["See PREREG §10 for the registered deviations from the brief."]
    open(out_path, "w").write("\n".join(L) + "\n")
    return v

if __name__ == "__main__":
    a = sys.argv
    kw = {}
    if "--pks" in a: kw["pks_path"] = a[a.index("--pks") + 1]
    if "--deviations" in a: kw["deviations_path"] = a[a.index("--deviations") + 1]
    if "--notes" in a: kw["notes_path"] = a[a.index("--notes") + 1]
    if "--robust" in a: kw["robust_path"] = a[a.index("--robust") + 1]
    v = build(a[1], a[2], a[3], **kw)
    print("PERSONAL", "PASSES" if v["passes"] else "FAILS")
