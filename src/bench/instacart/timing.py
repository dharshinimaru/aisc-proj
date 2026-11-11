"""bench5: size and single-thread CPU inference time of (g). usage: OMP_NUM_THREADS=1 python -I timing.py -> data/bench5/timing.json"""
import sys, os, json, pickle, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from features import *
from models import *
FZ = json.load(open(f"{ROOT}/data/bench5/frozen.json")); W = pickle.load(open(f"{CACHE}/test/W.pkl", "rb"))
ctx = Ctx(); users, groups = load_users("test"); rng = np.random.default_rng(5); sel = rng.choice(len(users), 200, replace=False)
out = {}
for n in (3, 10, 30):
    te, tc, tf, tfit, tscore, nev, ntr = [], [], [], [], [], 0, 0
    for i in sel:
        u = users.iloc[i]; up = UserPack(ctx, groups[int(u.user_id)]); W0 = int(u.W0); w = W[(n, int(u.fold))]
        t0 = time.perf_counter(); _, trows = user_events(ctx, up, W0, n, "train"); Str = stack(trows); t1 = time.perf_counter()
        if not len(Str["y"]): continue
        s_off = score_g0(Str, w); v = fit_user(Str, s_off, tau_vec(*FZ["g_tau2"][str(n)])); t2 = time.perf_counter()
        evs = single_events(up, W0, W0 + T_WIN)
        if not evs: continue
        t3 = time.perf_counter()
        for (t, a, q) in evs:
            r = event(ctx, up, W0 - n, W0, t, a, q); S1 = stack([r]); pred_g(S1, w, v)
        t4 = time.perf_counter()
        tf.append(t1 - t0); tfit.append(t2 - t1); tscore.append((t4 - t3) / len(evs)); ntr += len(Str["y"])
    out[n] = {"users": len(tf), "history_features_ms_per_user": 1e3 * float(np.mean(tf)), "fit_ms_per_user": 1e3 * float(np.mean(tfit)),
              "fit_ms_p99": 1e3 * float(np.percentile(tfit, 99)), "score_ms_per_decision": 1e3 * float(np.mean(tscore)), "score_ms_p99": 1e3 * float(np.percentile(tscore, 99)),
              "train_events_per_user": ntr / len(tf)}
out["size"] = {"pooled_w_floats": F, "user_vector_floats": DZ, "user_vector_bytes": DZ * 4, "pca16_table_bytes": int(ctx.pca.nbytes), "emb384_table_bytes": int(ctx.emb.nbytes),
               "note": "MiniLM-L6 model (~90 MB) only needed to embed new product names"}
json.dump(out, open(f"{ROOT}/data/bench5/timing.json", "w"), indent=1); print(json.dumps(out, indent=1))
