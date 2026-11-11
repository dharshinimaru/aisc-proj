"""
Reproducibility digests for the metadata file written by fetch_meta.py.
  file_sha256     SHA-256 of the parquet bytes (can differ across pyarrow versions that write different bytes).
  content_digest  SHA-256 over the rows sorted by (ranking_id, split, file_idx, row_group, row_in_rg), each rendered as
                  "ranking_id|user_id|created_at(ns)|has_label|image_0_uid|image_1_uid|is_tie|split|file_idx|row_group|row_in_rg\n".
                  Independent of parquet encoding, row order and library versions.
  shard_list_sha256  SHA-256 of the sorted shard file names joined by "\n".
usage: python -I digest_meta.py <meta.parquet>   (needs <meta.parquet>.files.json written by fetch_meta.py)
"""
import hashlib, json, sys
import pyarrow, pyarrow.parquet as pq

path = sys.argv[1]
h = hashlib.sha256()
with open(path, "rb") as f:
    for chunk in iter(lambda: f.read(1 << 20), b""):
        h.update(chunk)
files = json.load(open(path + ".files.json"))
t = pq.read_table(path).to_pandas().sort_values(["ranking_id", "split", "file_idx", "row_group", "row_in_rg"], kind="stable")
c = hashlib.sha256()
for r in t.itertuples(index=False):
    c.update(f"{r.ranking_id}|{r.user_id}|{int(r.created_at.value)}|{int(r.has_label)}|{r.image_0_uid}|{r.image_1_uid}|{int(r.is_tie)}|{r.split}|{r.file_idx}|{r.row_group}|{r.row_in_rg}\n".encode())
print(json.dumps({
    "rows": len(t), "shards": len(files),
    "shard_list_sha256": hashlib.sha256("\n".join(sorted(f.split("/data/")[1] for f in files)).encode()).hexdigest(),
    "file_sha256": h.hexdigest(), "file_bytes": __import__("os").path.getsize(path),
    "content_digest": c.hexdigest(), "pyarrow": pyarrow.__version__,
}, indent=2))
