"""
Fetch Pick-a-Pic metadata (no images, no preference direction) from a Hugging Face parquet mirror by reading only the
metadata columns of every shard. The only label-derived value kept is `is_tie` (label_0 == label_1): enough to count
non-tie judgments per user, not enough to know which image was preferred.

usage: python -I fetch_meta.py <repo> <out.parquet> [--threads 8]
"""
import os, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from rangefile import RangeFile
from concurrent.futures import ThreadPoolExecutor, as_completed
import pyarrow as pa
import pyarrow.parquet as pq
from huggingface_hub import HfFileSystem

repo, out = sys.argv[1], sys.argv[2]
threads = int(sys.argv[sys.argv.index("--threads") + 1]) if "--threads" in sys.argv else 8
COLS = ["user_id", "created_at", "ranking_id", "has_label", "label_0", "label_1", "image_0_uid", "image_1_uid"]

fs = HfFileSystem()
files = sorted(fs.glob(f"datasets/{repo}/data/*.parquet"))
print(f"{len(files)} shards", flush=True)

PARTS = out + ".parts"
os.makedirs(PARTS, exist_ok=True)

def one(idx_path):
    """One shard, checkpointed to disk so a crash or rate limit never costs the finished shards."""
    idx, path = idx_path
    part = os.path.join(PARTS, f"{idx:04d}.parquet")
    if os.path.exists(part):
        return idx, pq.read_table(part)
    for attempt in range(5):
        try:
            tbl = one_shard(idx, path)
            pq.write_table(tbl, part + ".tmp")
            os.replace(part + ".tmp", part)
            return idx, tbl
        except Exception as e:
            print(f"shard {idx} attempt {attempt+1} failed: {type(e).__name__} {str(e)[:120]}", flush=True)
            time.sleep(10 * (attempt + 1))
    raise RuntimeError(f"shard {idx} failed after 5 attempts")

def one_shard(idx, path):
    url = f"https://huggingface.co/datasets/{repo}/resolve/main/" + path.split(f"datasets/{repo}/", 1)[1]
    if True:
        f = RangeFile(url)
        pf = pq.ParquetFile(f)
        names = pf.schema_arrow.names
        cols = [c for c in COLS if c in names]
        rows = []
        for rg in range(pf.metadata.num_row_groups):
            t = pf.read_row_group(rg, columns=cols)
            n = t.num_rows
            d = {c: t.column(c) for c in cols}
            has_pair = "label_0" in d and "label_1" in d
            tie = (pa.compute.equal(d["label_0"], d["label_1"]) if has_pair else pa.array([False] * n))
            tbl = pa.table({
                "file_idx": pa.array([idx] * n, pa.int32()),
                "row_group": pa.array([rg] * n, pa.int32()),
                "row_in_rg": pa.array(range(n), pa.int32()),
                "split": pa.array([path.split("/")[-1].split("-")[0]] * n),
                **{c: d[c] for c in cols if c not in ("label_0", "label_1")},
                "is_tie": tie,
            })
            rows.append(tbl)
    return pa.concat_tables(rows)

import pyarrow.compute as pc  # noqa: E402  (pa.compute needs this import)
pa.compute = pc
t0 = time.time()
parts = {}
with ThreadPoolExecutor(max_workers=threads) as ex:
    futs = [ex.submit(one, (i, p)) for i, p in enumerate(files)]
    for k, fu in enumerate(as_completed(futs), 1):
        idx, tbl = fu.result()
        parts[idx] = tbl
        if k % 25 == 0 or k == len(files):
            print(f"{k}/{len(files)} shards, {sum(t.num_rows for t in parts.values())} rows, {time.time()-t0:.0f}s", flush=True)

table = pa.concat_tables([parts[i] for i in sorted(parts)])
meta = {"files": files}
pq.write_table(table, out)
import json
open(out + ".files.json", "w").write(json.dumps(files))
print(f"wrote {table.num_rows} rows to {out} in {time.time()-t0:.0f}s", flush=True)
