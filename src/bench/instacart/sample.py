"""bench5: draw the LLM sample: 10 TEST users per fold (100), rng(20261112), folds 0..9 in order, from user ids and folds only (no labels).
usage: python -I sample.py  -> data/bench5/sample.json"""
import json, os
import numpy as np, pandas as pd
ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".."))
u = pd.read_parquet(f"{ROOT}/data/bench5/cache/users.parquet"); u = u[u.split == "test"].sort_values("user_id")
rng = np.random.default_rng(20261112); out = []
for f in range(10):
    ids = u.user_id[u.fold == f].values
    out += [{"user_id": int(i), "fold": f} for i in rng.choice(ids, 10, replace=False)]
json.dump({"seed": 20261112, "users": out}, open(f"{ROOT}/data/bench5/sample.json", "w"), indent=1)
print(len(out), "users;", sorted({o['fold'] for o in out}))
