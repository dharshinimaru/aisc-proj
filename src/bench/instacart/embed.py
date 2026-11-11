"""bench5: local sentence embeddings of product names (all-MiniLM-L6-v2, 384-d), then a label-free PCA to 16 dims.
usage: python -I embed.py   -> data/bench5/cache/emb.npz  (pid array, emb384 float32 L2-normalised, pca16 float32)"""
import os
import numpy as np, pandas as pd
ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".."))
CACHE = f"{ROOT}/data/bench5/cache"
from sentence_transformers import SentenceTransformer
p = pd.read_parquet(f"{CACHE}/products.parquet")
m = SentenceTransformer("sentence-transformers/all-MiniLM-L6-v2", device="cpu")
E = m.encode(p.product_name.tolist(), batch_size=256, normalize_embeddings=True, show_progress_bar=False).astype(np.float32)
X = E - E.mean(0)
U, S, Vt = np.linalg.svd(X, full_matrices=False)
P = (X @ Vt[:16].T).astype(np.float32); P /= P.std()          # unit-variance overall scale
np.savez(f"{CACHE}/emb.npz", pid=p.product_id.values, emb=E, pca16=P, var_explained=(S[:16] ** 2).sum() / (S ** 2).sum())
print("embedded", E.shape, "PCA16 variance explained", float((S[:16] ** 2).sum() / (S ** 2).sum()))
