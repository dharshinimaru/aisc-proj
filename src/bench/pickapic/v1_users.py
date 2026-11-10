"""
Collect the set of user ids present in Pick-a-Pic v1 (from aniketr/pickapic-embeds, pickapic_v1-clip-l14.zip), per split,
reading ONLY the `user_ids_record` field of each shard. Used to decide which users PickScore (trained on v1) has seen.

usage: python -I v1_users.py <out.json>
"""
import io, json, os, sys, time, warnings, zipfile
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
warnings.simplefilter("ignore")
import numpy as np, torch
from numpy._core import multiarray as _ma
from rangefile import RangeFile

ALLOW = [(_ma._reconstruct, "numpy.core.multiarray._reconstruct"), (_ma.scalar, "numpy.core.multiarray.scalar"), np.ndarray, np.dtype] + \
        [type(np.dtype(t)) for t in ("float16", "float32", "float64", "int64", "int32", "uint8", "bool")]
zf = zipfile.ZipFile(RangeFile("https://huggingface.co/datasets/aniketr/pickapic-embeds/resolve/main/embeddings/pickapic_v1-clip-l14.zip", window=8 << 20))
members = [i for i in zf.infolist() if i.filename.endswith(".pt")]
print(len(members), "v1 shards", flush=True)
by_split: dict[str, set] = {}
t0 = time.time()
for k, info in enumerate(members, 1):
    split = info.filename.split("/")[1]          # e.g. train-no-ties
    with zf.open(info) as m:
        buf = io.BytesIO(m.read())
    with torch.serialization.safe_globals(ALLOW):
        obj = torch.load(buf, map_location="cpu", weights_only=True)
    by_split.setdefault(split, set()).update(int(u) for u in obj["user_ids_record"])
    del obj, buf
    print(f"{k}/{len(members)} {info.filename} users so far {len(set().union(*by_split.values()))} {time.time()-t0:.0f}s", flush=True)
json.dump({s: sorted(u) for s, u in by_split.items()}, open(sys.argv[1], "w"))
print("wrote", sys.argv[1], flush=True)
