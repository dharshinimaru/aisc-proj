"""bench3 step 1: draw the 60-user sample (PREREG section 3). Uses only user ids, folds and judgment ordering -- no labels.
usage: python -I b3_sample.py <feat_dir> <meta.parquet> <out.json>"""
import json, sys
import numpy as np, pyarrow.parquet as pq
feat, meta_path, out = sys.argv[1:4]
SEED_FOLDS, N_FOLDS, HIST, SAMPLE_SEED, PER_FOLD = 20261110, 10, 250, 20261111, 6
rid, uid, ts = (np.load(f"{feat}/{k}.npy") for k in ("rid", "uid", "ts"))   # NOT y
order = np.lexsort((rid, ts, uid)); rid, uid = rid[order], uid[order]
users, starts, counts = np.unique(uid, return_index=True, return_counts=True)
start_of, count_of = dict(zip(users.tolist(), starts.tolist())), dict(zip(users.tolist(), counts.tolist()))
meta = pq.read_table(meta_path, columns=["ranking_id", "user_id", "is_tie"]).to_pandas()
meta = meta[~meta.is_tie].drop_duplicates("ranking_id")
mc = meta.groupby("user_id").size()
eligible = set(mc[mc >= 250].index.tolist())
selected = sorted(u for u in eligible if count_of.get(u, 0) >= HIST)
perm = np.random.default_rng(SEED_FOLDS).permutation(np.array(selected))
fold_of = {int(u): i % N_FOLDS for i, u in enumerate(perm)}
rng = np.random.default_rng(SAMPLE_SEED)
sample = []
for k in range(N_FOLDS):
    members = sorted(u for u in selected if fold_of[u] == k)
    sample += [int(x) for x in rng.choice(np.array(members), PER_FOLD, replace=False)]
rows = {str(u): [int(r) for r in rid[start_of[u]:start_of[u] + HIST]] for u in sample}
json.dump({"selected": len(selected), "users": sample, "fold": {str(u): fold_of[u] for u in sample}, "rids": rows}, open(out, "w"))
print(len(selected), "selected;", len(sample), "sampled;", [fold_of[u] for u in sample][:12])
