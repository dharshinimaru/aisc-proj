"""
PickScore score difference for every non-tie judgment (PREREG section 6): PS = exp(logit_scale) * cos(text, image), using the
precomputed PickScore (CLIP-H) features and the model's own logit_scale. Output: ps_rid.npy, ps_diff.npy (PS(image0) - PS(image1)).

usage: python -I prep_pks.py <out_dir>
"""
import io, json, os, struct, sys, time, warnings, zipfile
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
warnings.simplefilter("ignore")
import numpy as np, torch
from numpy._core import multiarray as _ma
from rangefile import RangeFile

out_dir = sys.argv[1]
ALLOW = [(_ma._reconstruct, "numpy.core.multiarray._reconstruct"), (_ma.scalar, "numpy.core.multiarray.scalar"), np.ndarray, np.dtype] + \
        [type(np.dtype(t)) for t in ("float16", "float32", "float64", "int64", "int32", "uint8", "bool")]
f = RangeFile("https://huggingface.co/yuvalkirstain/PickScore_v1/resolve/main/model.safetensors", window=1 << 20)
f.seek(0); n = struct.unpack("<Q", f.read(8))[0]; hdr = json.loads(f.read(n)); e = hdr["logit_scale"]
f.seek(8 + n + e["data_offsets"][0]); scale = float(np.exp(np.frombuffer(f.read(e["data_offsets"][1] - e["data_offsets"][0]), dtype=np.float32)[0]))
print(f"logit_scale.exp() = {scale:.6f}", flush=True)

t0 = time.time()
zf = zipfile.ZipFile(RangeFile("https://huggingface.co/datasets/aniketr/pickapic-embeds/resolve/main/embeddings/pickapic_v2-pickscore-v1.zip", window=8 << 20))
members = sorted([i for i in zf.infolist() if i.filename.endswith(".pt") and "-no-ties/" in i.filename], key=lambda i: i.filename)
rid, diff = [], []
for k, info in enumerate(members, 1):
    with zf.open(info) as m:
        buf = io.BytesIO(m.read())
    with torch.serialization.safe_globals(ALLOW):
        obj = torch.load(buf, map_location="cpu", weights_only=True)
    txt = torch.cat(obj["text_features_record"], 0); img = torch.stack(list(obj["image_features_record"]), 0)
    txt = torch.nn.functional.normalize(txt, dim=-1); img = torch.nn.functional.normalize(img, dim=-1)
    ps = scale * (txt[:, None, :] * img).sum(-1)                         # (N, 2)
    rid.append(np.array(obj["ranking_ids_record"], dtype=np.int64)); diff.append((ps[:, 0] - ps[:, 1]).numpy().astype(np.float32))
    del obj, buf
    print(f"{k}/{len(members)} {info.filename} {time.time()-t0:.0f}s", flush=True)
rid, diff = np.concatenate(rid), np.concatenate(diff)
_, first = np.unique(rid, return_index=True); first.sort()
np.save(os.path.join(out_dir, "ps_rid.npy"), rid[first]); np.save(os.path.join(out_dir, "ps_diff.npy"), diff[first])
json.dump({"logit_scale_exp": scale, "rows": int(len(first)), "seconds": time.time() - t0}, open(os.path.join(out_dir, "pks_prep.json"), "w"))
print(f"wrote {len(first)} rows in {time.time()-t0:.0f}s", flush=True)
