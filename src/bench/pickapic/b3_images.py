"""bench3: fetch thumbnails (longest side <=256, JPEG q85) + captions for judgments 151-250 of the sample users (PREREG section 2/3).
Streams whole row groups (the shards have no page index), keeps only the needed rows, writes data/bench3/cache/img/<rid>_<0|1>.jpg and
captions/<rid>.txt. Resumable. usage: python -I b3_images.py <sample.json> <meta.parquet> <files.json> <out_dir> [--threads 24]"""
import io, json, os, sys, time, threading
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from concurrent.futures import ThreadPoolExecutor
import pyarrow.parquet as pq
from PIL import Image
from rangefile import RangeFile
sample_p, meta_p, files_p, out = sys.argv[1:5]
threads = int(sys.argv[sys.argv.index("--threads") + 1]) if "--threads" in sys.argv else 24
s = json.load(open(sample_p)); files = json.load(open(files_p))
need = sorted({r for u in s["users"] for r in s["rids"][str(u)][150:250]})
m = pq.read_table(meta_p, columns=["ranking_id", "file_idx", "row_group", "row_in_rg"]).to_pandas().drop_duplicates("ranking_id").set_index("ranking_id")
groups = {}
for r in need:
    fi, rg, row = m.loc[r]; groups.setdefault((int(fi), int(rg)), []).append((int(row), r))
os.makedirs(f"{out}/img", exist_ok=True); os.makedirs(f"{out}/cap", exist_ok=True)
def done(rows): return all(os.path.exists(f"{out}/img/{r}_1.jpg") and os.path.exists(f"{out}/cap/{r}.txt") for _, r in rows)
todo = [(k, v) for k, v in groups.items() if not done(v)]
print(f"{len(need)} judgments, {len(groups)} row groups, {len(todo)} to do", flush=True)
lock = threading.Lock(); stat = {"n": 0, "bytes": 0, "t": time.time()}
def thumb(b):
    im = Image.open(io.BytesIO(b)).convert("RGB"); im.thumbnail((256, 256), Image.LANCZOS)
    o = io.BytesIO(); im.save(o, "JPEG", quality=85); return o.getvalue(), im.size
def work(item):
    (fi, rg), rows = item; p = files[fi]
    url = "https://huggingface.co/datasets/liuhuohuo2/pick-a-pic-v2/resolve/main/" + p.split("pick-a-pic-v2/", 1)[1]
    for attempt in range(6):
        try:
            f = RangeFile(url, window=1 << 20); t = pq.ParquetFile(f).read_row_group(rg, columns=["ranking_id", "caption", "jpg_0", "jpg_1"])
            break
        except Exception as e:
            time.sleep(5 * (attempt + 1))
    else: raise RuntimeError(f"row group {fi}/{rg} failed")
    for row, r in rows:
        assert t.column("ranking_id")[row].as_py() == r, "row/ranking_id mismatch"
        for k in (0, 1):
            b, sz = thumb(t.column(f"jpg_{k}")[row].as_py()["bytes"] if isinstance(t.column(f"jpg_{k}")[row].as_py(), dict) else t.column(f"jpg_{k}")[row].as_py())
            open(f"{out}/img/{r}_{k}.jpg", "wb").write(b)
        open(f"{out}/cap/{r}.txt", "w").write(t.column("caption")[row].as_py())
    with lock:
        stat["n"] += 1; stat["bytes"] += f.bytes
        if stat["n"] % 50 == 0: print(f"{stat['n']}/{len(todo)} groups, {stat['bytes']/1e9:.1f} GB, {time.time()-stat['t']:.0f}s", flush=True)
with ThreadPoolExecutor(threads) as ex: list(ex.map(work, todo))
print("done", stat, flush=True)
