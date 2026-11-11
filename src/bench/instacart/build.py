"""bench5 step 1: verify the data, build users / splits / items / popularity. See data/bench5/PREREG.md.

usage: python -I build.py
Writes data/bench5/cache/{users,items,pop,products}.parquet. Test labels are *not* inspected here: only
structural counts, and truth-dependent statistics on DEV users, are printed.
"""
import os, sys, json
import numpy as np, pandas as pd

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".."))
RAW, CACHE = f"{ROOT}/data/bench5/raw", f"{ROOT}/data/bench5/cache"
EXPECT = dict(orders=3421083, order_products__prior=32434489, order_products__train=1384617, products=49688, aisles=134, departments=21)
MIN_ORDERS, T_WIN, SPLIT_SEED, N_FOLDS = 35, 5, 20261110, 10

def load():
    d = {k: pd.read_csv(f"{RAW}/{k}.csv") for k in EXPECT}
    for k, v in EXPECT.items():
        assert len(d[k]) == v, (k, len(d[k]), v)
    assert d["orders"].user_id.nunique() == 206209
    return d

def main():
    os.makedirs(CACHE, exist_ok=True)
    d = load()
    print("verified counts:", {k: len(d[k]) for k in EXPECT}, "users 206209")
    o = d["orders"].sort_values(["user_id", "order_number"]).copy()
    # absolute day of each order (first order = day 0), from days_since_prior_order
    o["day"] = o.groupby("user_id").days_since_prior_order.transform(lambda s: s.fillna(0).cumsum())
    # An "order" for this benchmark = an order whose contents are published (prior + train; Kaggle's 'test' orders have none).
    oc = o[o.eval_set.isin(["prior", "train"])].copy()
    oc["pos"] = oc.groupby("user_id").cumcount()
    n_ord = oc.groupby("user_id").size().rename("n_orders")
    print("users by #orders with contents: >=35:", int((n_ord >= MIN_ORDERS).sum()), "of", len(n_ord))
    users = n_ord[n_ord >= MIN_ORDERS].reset_index()
    users["W0"] = users.n_orders - T_WIN                       # first window position
    rng = np.random.default_rng(SPLIT_SEED)
    perm = rng.permutation(len(users))
    n_dev = int(round(0.2 * len(users)))
    users["split"] = "test"; users.loc[perm[:n_dev], "split"] = "dev"
    # 10 user-level folds over the TEST users (dev users get 5 folds of their own, used only for cross-fit while developing)
    users["fold"] = -1
    te = np.where(users.split == "test")[0]; dv = np.where(users.split == "dev")[0]
    users.loc[te[rng.permutation(len(te))], "fold"] = np.arange(len(te)) % N_FOLDS
    users.loc[dv[rng.permutation(len(dv))], "fold"] = np.arange(len(dv)) % 5
    print("eligible users", len(users), "dev", len(dv), "test", len(te), "| test per fold", np.bincount(users.fold[te]).tolist())

    oc = oc.merge(users[["user_id", "W0", "split"]], on="user_id")
    allp = pd.concat([d["order_products__prior"], d["order_products__train"]])
    allp = allp.merge(d["products"][["product_id", "aisle_id"]], on="product_id")
    items = allp.merge(oc[["order_id", "user_id", "pos", "day", "W0", "split"]], on="order_id")
    items["in_window"] = items.pos >= items.W0
    # popularity: purchase counts over every order outside any eligible user's test window (label-free w.r.t. test windows)
    ineligible_rows = allp.merge(o[["order_id", "user_id"]], on="order_id")
    elig = set(users.user_id)
    ineligible_rows = ineligible_rows[~ineligible_rows.user_id.isin(elig)]
    pre_window = items[~items.in_window]
    pop = pd.concat([ineligible_rows.groupby("product_id").size(), pre_window.groupby("product_id").size()], axis=1).fillna(0).sum(axis=1)
    pop = pop.rename("pop").reset_index()
    prods = d["products"].merge(pop, on="product_id", how="left").fillna({"pop": 0})
    prods["pop"] = prods["pop"].astype(np.int64)
    items = items[["user_id", "pos", "order_id", "product_id", "aisle_id", "add_to_cart_order", "day", "in_window"]].sort_values(["user_id", "pos", "add_to_cart_order"])
    items.to_parquet(f"{CACHE}/items.parquet"); users.to_parquet(f"{CACHE}/users.parquet"); prods.to_parquet(f"{CACHE}/products.parquet")
    d["aisles"].to_parquet(f"{CACHE}/aisles.parquet")

    # structural counts of the decision set (decision = window (user, order, aisle) with exactly one item)
    w = items[items.in_window]
    g = w.groupby(["user_id", "pos", "aisle_id"]).size().rename("k").reset_index()
    g = g.merge(users[["user_id", "split"]], on="user_id")
    for sp in ("dev", "test"):
        gs = g[g.split == sp]
        print(f"[{sp}] window (order,aisle) groups {len(gs)}; decisions (exactly 1 item) {int((gs.k == 1).sum())}; "
              f"excluded groups with 2+ items {int((gs.k > 1).sum())} ({(gs.k > 1).mean():.3f} of groups)")
    # DEV-only truth statistics
    dv_ids = set(users.user_id[users.split == "dev"])
    wd = w[w.user_id.isin(dv_ids)]
    nb = wd.groupby(["user_id", "pos"]).aisle_id.agg(lambda s: s.duplicated().any()).mean()
    print(f"[dev] share of window orders with >=1 aisle having 2+ items: {nb:.3f}")
    json.dump({"users": len(users), "dev": len(dv), "test": len(te)}, open(f"{CACHE}/build_counts.json", "w"))

if __name__ == "__main__":
    main()
