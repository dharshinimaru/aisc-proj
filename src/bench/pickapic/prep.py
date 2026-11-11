"""
Stage 1: build the per-judgment feature table from the precomputed CLIP ViT-L/14 embeddings (see PREREG.md section 4).

For every non-tie judgment: ranking_id, user_id, y (1 iff the user preferred image 0), d = e0 - e1 (768), s = t.e0 - t.e1.
Joined to the metadata (created_at) by ranking_id; de-duplicated by ranking_id (first occurrence); coverage is reported.

usage: python -I prep.py <meta.parquet> <out_dir>
"""
import io, json, os, sys, time, warnings, zipfile
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
warnings.simplefilter("ignore")
import numpy as np, pyarrow.parquet as pq, torch
from numpy._core import multiarray as _ma
from rangefile import RangeFile

meta_path, out_dir = sys.argv[1], sys.argv[2]
os.makedirs(out_dir, exist_ok=True)
ALLOW = [(_ma._reconstruct, "numpy.core.multiarray._reconstruct"), (_ma.scalar, "numpy.core.multiarray.scalar"), np.ndarray, np.dtype] + \
        [type(np.dtype(t)) for t in ("float16", "float32", "float64", "int64", "int32", "uint8", "bool")]
URL = "https://huggingface.co/datasets/aniketr/pickapic-embeds/resolve/main/embeddings/pickapic_v2-clip-l14.zip"

t0 = time.time()
zf = zipfile.ZipFile(RangeFile(URL, window=8 << 20))
members = sorted([i for i in zf.infolist() if i.filename.endswith(".pt") and "-no-ties/" in i.filename], key=lambda i: i.filename)
print(f"{len(members)} no-ties members", flush=True)
rid, uid, ys, ds, ss = [], [], [], [], []
for k, info in enumerate(members, 1):
    with zf.open(info) as m:
        buf = io.BytesIO(m.read())
    with torch.serialization.safe_globals(ALLOW):
        obj = torch.load(buf, map_location="cpu", weights_only=True)
    txt = torch.cat(obj["text_features_record"], 0)                       # (N, 768)
    img = torch.stack([x for x in obj["image_features_record"]], 0)         # (N, 2, 768)
    pref = np.array(obj["user_pref_record"], dtype=np.float32)              # (N, 2)
    rid.append(np.array(obj["ranking_ids_record"], dtype=np.int64)); uid.append(np.array(obj["user_ids_record"], dtype=np.int64))
    ys.append((pref[:, 0] > pref[:, 1]).astype(np.uint8))
    ds.append((img[:, 0] - img[:, 1]).numpy().astype(np.float32))
    ss.append(((txt * img[:, 0]).sum(-1) - (txt * img[:, 1]).sum(-1)).numpy().astype(np.float32))
    del obj, buf, txt, img
    print(f"{k}/{len(members)} {info.filename} rows so far {sum(len(r) for r in rid)} {time.time()-t0:.0f}s", flush=True)

rid, uid, y, d, s = np.concatenate(rid), np.concatenate(uid), np.concatenate(ys), np.concatenate(ds), np.concatenate(ss)
_, first = np.unique(rid, return_index=True); first.sort()
print(f"embedding rows {len(rid)}, distinct ranking_id {len(first)}", flush=True)
rid, uid, y, d, s = rid[first], uid[first], y[first], d[first], s[first]

meta = pq.read_table(meta_path, columns=["ranking_id", "user_id", "created_at", "is_tie"]).to_pandas()
meta = meta[~meta.is_tie].drop_duplicates("ranking_id").set_index("ranking_id")
inter = np.isin(rid, meta.index.values)
print(f"embedding rows found in non-tie metadata: {inter.sum()}/{len(rid)}; metadata non-tie rows with embeddings: {inter.sum()}/{len(meta)} ({100*inter.sum()/len(meta):.2f}%)", flush=True)
rid, uid, y, d, s = rid[inter], uid[inter], y[inter], d[inter], s[inter]
mu = meta.loc[rid, "user_id"].values
print(f"user id disagreements with metadata: {(mu != uid).sum()}", flush=True)
ts = meta.loc[rid, "created_at"].values.astype("datetime64[ns]").astype(np.int64)

np.save(os.path.join(out_dir, "rid.npy"), rid); np.save(os.path.join(out_dir, "uid.npy"), uid); np.save(os.path.join(out_dir, "ts.npy"), ts)
np.save(os.path.join(out_dir, "y.npy"), y); np.save(os.path.join(out_dir, "d.npy"), d); np.save(os.path.join(out_dir, "s.npy"), s)
json.dump({"rows": int(len(rid)), "users": int(len(np.unique(uid))), "seconds": time.time() - t0,
           "metadata_nontie_rows": int(len(meta)), "coverage": float(len(rid) / len(meta))}, open(os.path.join(out_dir, "prep.json"), "w"))
print(f"wrote {len(rid)} rows, {len(np.unique(uid))} users in {time.time()-t0:.0f}s", flush=True)
