"""
Fidelity spot-check of third-party precomputed PickScore (CLIP-H) embeddings (aniketr/pickapic-embeds) against embeddings
computed locally with openai/clip-vit-large-patch14 from the dataset's own image bytes and captions.
Prints cosine similarities only (no preference labels are read or printed).

usage: python -I pks_check.py <meta.parquet> <n_pairs>
"""
import io, os, sys, time, zipfile, warnings
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
warnings.simplefilter("ignore")
import numpy as np, pyarrow.parquet as pq, torch
from PIL import Image
from rangefile import RangeFile
from numpy._core import multiarray as _ma
from transformers import AutoModel, AutoProcessor

meta_path, n_pairs = sys.argv[1], int(sys.argv[2])
REPO = "liuhuohuo2/pick-a-pic-v2"
ALLOW = [(_ma._reconstruct, "numpy.core.multiarray._reconstruct"), (_ma.scalar, "numpy.core.multiarray.scalar"), np.ndarray, np.dtype] + \
        [type(np.dtype(t)) for t in ("float16", "float32", "float64", "int64", "int32", "uint8", "bool")]

t0 = time.time()
zf = zipfile.ZipFile(RangeFile("https://huggingface.co/datasets/aniketr/pickapic-embeds/resolve/main/embeddings/pickapic_v2-pickscore-v1.zip", window=8 << 20))
with zf.open("pickapic_v2-pickscore-v1/train-no-ties/part12.pt") as m:
    buf = io.BytesIO(m.read())
with torch.serialization.safe_globals(ALLOW):
    part = torch.load(buf, map_location="cpu", weights_only=True)
pre_idx = {r: i for i, r in enumerate(part["ranking_ids_record"])}

meta = pq.read_table(meta_path, columns=["file_idx", "row_group", "row_in_rg", "ranking_id", "split"]).to_pandas()
meta = meta[meta.ranking_id.isin(pre_idx.keys())].sort_values(["file_idx", "row_group", "row_in_rg"])
files = [l for l in open(meta_path + ".files.json").read().split('"')[1::2]]
rng = np.random.default_rng(7)
rgs = meta.groupby(["file_idx", "row_group"]).size().reset_index(name="n")
picked = rgs.sample(frac=1, random_state=7).head(60)

model = AutoModel.from_pretrained("yuvalkirstain/PickScore_v1").to("mps").eval()

def img_feats(px):
    out = model.get_image_features(pixel_values=px)
    x = out if isinstance(out, torch.Tensor) else out.pooler_output
    return model.visual_projection(x) if x.shape[-1] != model.config.projection_dim else x

def txt_feats(ids, mask):
    out = model.get_text_features(input_ids=ids, attention_mask=mask)
    x = out if isinstance(out, torch.Tensor) else out.pooler_output
    return model.text_projection(x) if x.shape[-1] != model.config.projection_dim else x
proc = AutoProcessor.from_pretrained("laion/CLIP-ViT-H-14-laion2B-s32B-b79K")
cos0, cos1, cos_swap0, cos_txt, nbytes, done = [], [], [], [], 0, 0
for _, r in picked.iterrows():
    if done >= n_pairs: break
    rel = files[int(r.file_idx)].split(f"datasets/{REPO}/", 1)[1]
    f = RangeFile(f"https://huggingface.co/datasets/{REPO}/resolve/main/{rel}", window=1 << 20)
    pf = pq.ParquetFile(f)
    tb = pf.read_row_group(int(r.row_group), columns=["ranking_id", "caption", "jpg_0", "jpg_1"]).to_pydict()
    nbytes += f.bytes
    for j, rid in enumerate(tb["ranking_id"]):
        if rid not in pre_idx or done >= n_pairs: continue
        k = pre_idx[rid]
        imgs = [Image.open(io.BytesIO(tb["jpg_0"][j]["bytes"] if isinstance(tb["jpg_0"][j], dict) else tb["jpg_0"][j])).convert("RGB"),
                Image.open(io.BytesIO(tb["jpg_1"][j]["bytes"] if isinstance(tb["jpg_1"][j], dict) else tb["jpg_1"][j])).convert("RGB")]
        with torch.no_grad():
            px = proc(images=imgs, return_tensors="pt")["pixel_values"].to("mps")
            ie = torch.nn.functional.normalize(img_feats(px).float(), dim=-1).cpu()
            tk = proc(text=[tb["caption"][j]], return_tensors="pt", padding="max_length", truncation=True, max_length=77)
            te = torch.nn.functional.normalize(txt_feats(tk["input_ids"].to("mps"), tk["attention_mask"].to("mps")).float(), dim=-1).cpu()
        pre_i = part["image_features_record"][k]; pre_t = part["text_features_record"][k]
        cos0.append(float((ie[0] * pre_i[0]).sum())); cos1.append(float((ie[1] * pre_i[1]).sum()))
        cos_swap0.append(float((ie[0] * pre_i[1]).sum()))
        cos_txt.append(float((te[0] * pre_t[0]).sum()))
        done += 1
def s(x): x = np.array(x); return f"mean {x.mean():.5f}  min {x.min():.5f}  (n={len(x)})"
print(f"pairs checked: {done}, downloaded {nbytes/1e9:.2f} GB, {time.time()-t0:.0f}s")
print("image slot 0 local vs precomputed slot 0:", s(cos0))
print("image slot 1 local vs precomputed slot 1:", s(cos1))
print("control, slot 0 local vs precomputed slot 1 (should be low):", s(cos_swap0))
print("caption text local vs precomputed:", s(cos_txt))
