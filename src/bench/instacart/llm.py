"""bench5: (L) frontier LLM with the user's last n orders as text (PREREG section 5).

usage: python -I llm.py <estimate|smoke|run> [--max-cost 40]
The API key is read from ~/.personify/anthropic_key inside call_api only; it is never printed, logged or exported.
"""
import hashlib, json, os, sys, threading, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from concurrent.futures import ThreadPoolExecutor
import numpy as np, pandas as pd
from features import Ctx, UserPack, single_events, event, CACHE, ROOT, K, NS, T_WIN

LC = f"{CACHE}/llm"; RESP = f"{LC}/resp"
MODEL = "claude-sonnet-5-5"
P_IN, P_W, P_R, P_OUT = 2.00, 2.50, 0.10, 10.00            # $/MTok, PREREG section 5
CHARS_PER_TOKEN = 3.2; OUT_TOKENS = 140
SYSTEM = ("You predict which product a particular grocery shopper will buy in a given aisle. You are shown the shopper's recent orders (oldest first), "
          "then a new order in which the shopper bought exactly one product from one aisle. Give a probability for every listed option. The last option, "
          "'other', means any product that is not listed. Use the history (loyalty to products, variety seeking, reorder habits, product attributes such as "
          "organic, size or flavour). Reply with only a JSON object {\"probs\": [...]} with exactly one probability per option, in the order listed, summing to 1.")
SCHEMA = {"type": "object", "properties": {"probs": {"type": "array", "items": {"type": "number"}}}, "required": ["probs"], "additionalProperties": False}
mc = None
for i, a in enumerate(sys.argv):
    if a == "--max-cost": mc = float(sys.argv[i + 1])
MAX_COST = mc if mc is not None else 40.0

# ── data for the sampled users ────────────────────────────────────────────
_D = {}
def data():
    if _D: return _D
    sample = json.load(open(f"{ROOT}/data/bench5/sample.json"))["users"]
    ids = [s["user_id"] for s in sample]
    users = pd.read_parquet(f"{CACHE}/users.parquet").set_index("user_id")
    items = pd.read_parquet(f"{CACHE}/items.parquet"); items = items[items.user_id.isin(set(ids))]
    orders = pd.read_csv(f"{ROOT}/data/bench5/raw/orders.csv"); orders = orders[orders.user_id.isin(set(ids))]
    orders = orders[orders.eval_set.isin(["prior", "train"])].sort_values(["user_id", "order_number"]); orders["pos"] = orders.groupby("user_id").cumcount()
    prods = pd.read_parquet(f"{CACHE}/products.parquet").set_index("product_id"); aisles = pd.read_parquet(f"{CACHE}/aisles.parquet").set_index("aisle_id")
    ctx = Ctx(); groups = {u: g for u, g in items.groupby("user_id")}; og = {u: g.set_index("pos") for u, g in orders.groupby("user_id")}
    _D.update(sample=sample, users=users, ctx=ctx, groups=groups, og=og, pname=prods.product_name.to_dict(), aname=aisles.aisle.to_dict())
    return _D

def order_desc(og, pos):
    r = og.loc[pos]; d = r.days_since_prior_order
    return f"day {int(r.order_dow)}, {int(r.order_hour_of_day):02d}:00, " + (f"{int(d)} days after the previous order" if d == d else "first order")

def history_block(user, n):
    D = data(); W0 = int(D["users"].loc[user, "W0"]); g = D["groups"][user]; og = D["og"][user]
    if n == 0: return "No past orders are available for this shopper."
    lines = []
    for i, pos in enumerate(range(W0 - n, W0), 1):
        names = [D["pname"][p] for p in g[g.pos == pos].sort_values("add_to_cart_order").product_id]
        lines.append(f"Order {i} of {n} ({order_desc(og, pos)}): " + "; ".join(names))
    return "Recent orders of this shopper (oldest first):\n" + "\n".join(lines)

def decisions(user, n):
    """[(t, aisle, cands, y)] in the same order as run_test (user_events 'test')."""
    D = data(); W0 = int(D["users"].loc[user, "W0"]); up = UserPack(D["ctx"], D["groups"][user]); out = []
    for (t, a, q) in single_events(up, W0, W0 + T_WIN):
        r = event(D["ctx"], up, W0 - n, W0, t, a, q); out.append((t, a, [int(c) for c in r[6]], int(r[4])))
    return out

def build(user, n, dec):
    D = data(); t, a, cands, _ = dec
    q = (f"New order ({order_desc(D['og'][user], t)}).\nAisle: {D['aname'][a]}\nThe shopper bought exactly one product from this aisle. Options:\n"
         + "\n".join(f"{k}. {D['pname'][c]}" for k, c in enumerate(cands, 1)) + f"\n{len(cands) + 1}. other (any product not listed above)\nGive the probability of each option.")
    content = [{"type": "text", "text": history_block(user, n), "cache_control": {"type": "ephemeral"}}, {"type": "text", "text": q}]
    return {"model": MODEL, "max_tokens": 600, "system": SYSTEM, "messages": [{"role": "user", "content": content}],
            "thinking": {"type": "between_tools"}, "output_config": {"format": {"type": "json_schema", "schema": SCHEMA}}}

# ── estimate (cache-aware) and cut rule ───────────────────────────────────
_groups = {}
def group_info(user, n):
    key = (user, n)
    if key not in _groups:
        decs = decisions(user, n)
        h = len(history_block(user, n)) / CHARS_PER_TOKEN + len(SYSTEM) / CHARS_PER_TOKEN
        q = [len(build(user, n, d)["messages"][0]["content"][1]["text"]) / CHARS_PER_TOKEN for d in decs]
        _groups[key] = (len(decs), h, float(np.mean(q)) if q else 0.0)
    return _groups[key]
def est_group(user, n, scale=1.0):
    k, h, q = group_info(user, n); h *= scale; q *= scale
    if k == 0: return 0.0
    if n == 0: return k * ((h + q) * P_IN + OUT_TOKENS * P_OUT) / 1e6
    return (h * P_W + q * P_IN + OUT_TOKENS * P_OUT + (k - 1) * (h * P_R + q * P_IN + OUT_TOKENS * P_OUT)) / 1e6
def estimate(users, scale=1.0): return sum(est_group(u, n, scale) for u in users for n in NS)
def apply_cut(users, folds, cap, scale=1.0):
    users = list(users)
    while estimate(users, scale) * 1.25 > cap:
        by = {}
        for u in users: by.setdefault(folds[u], []).append(u)
        f = min(by, key=lambda k: (-len(by[k]), k)); users.remove(by[f][-1])
    return users

# ── API ───────────────────────────────────────────────────────────────────
_client = None
def call_api(body):
    global _client
    if _client is None:
        import anthropic
        key = open(os.path.expanduser("~/.personify/anthropic_key")).read().strip()
        _client = anthropic.Anthropic(api_key=key, max_retries=4, timeout=60.0)   # timeout added after a stall: default 600 s hung 48 requests
    return _client.messages.create(**body)
def cost_of(u): return (u["input"] * P_IN + u["cw"] * P_W + u["cr"] * P_R + u["out"] * P_OUT) / 1e6
spent = {"usd": 0.0, "stopped": False}; lock = threading.Lock()
def parse(r, ncand):
    if r.stop_reason != "end_turn": return None
    try:
        txt = next(b.text for b in r.content if b.type == "text"); p = np.array(json.loads(txt)["probs"], float)
        if p.shape != (ncand + 1,) or not np.isfinite(p).all(): return None
        p = np.clip(p, 0, None); return (p / p.sum()).tolist() if p.sum() > 0 else None
    except Exception: return None
def one(user, n, i, dec, first):
    body = build(user, n, dec); h = hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest(); path = f"{RESP}/{h}.json"
    if os.path.exists(path): return dict(json.load(open(path)), from_cache=True)
    for attempt in range(2):
        with lock:
            if spent["usd"] + 0.05 > MAX_COST: spent["stopped"] = True; raise RuntimeError("cost cap reached")
        t0 = time.time(); r = call_api(body); dt = time.time() - t0
        u = {"input": r.usage.input_tokens, "cw": r.usage.cache_creation_input_tokens or 0, "cr": r.usage.cache_read_input_tokens or 0, "out": r.usage.output_tokens}
        with lock: spent["usd"] += cost_of(u)
        p = parse(r, len(dec[2]))
        if p is not None: break
    rec = {"user": user, "n": n, "i": i, "p": p, "failed": p is None, "stop": r.stop_reason, "usage": u, "usd": cost_of(u), "latency": dt, "first": first, "attempts": attempt + 1}
    os.makedirs(RESP, exist_ok=True); json.dump(rec, open(path + ".tmp", "w")); os.replace(path + ".tmp", path)
    return dict(rec, from_cache=False)
def group(user, n):
    decs = decisions(user, n)
    if not decs: return []
    out = [one(user, n, 0, decs[0], True)]
    with ThreadPoolExecutor(8) as ex: out += list(ex.map(lambda i: one(user, n, i, decs[i], False), range(1, len(decs))))
    return out

if __name__ == "__main__":
    mode = sys.argv[1]; D = data(); users = [s["user_id"] for s in D["sample"]]; folds = {s["user_id"]: s["fold"] for s in D["sample"]}
    os.makedirs(LC, exist_ok=True)
    if mode in ("estimate", "run"):
        scale = json.load(open(f"{LC}/scale.json"))["scale"] if os.path.exists(f"{LC}/scale.json") else 1.0
        full = estimate(users, scale); kept = apply_cut(users, folds, MAX_COST, scale)
        calls = sum(group_info(u, n)[0] for u in kept for n in NS)
        print(f"estimate (chars/{CHARS_PER_TOKEN} tokens x scale {scale:.3f}, cache-aware): full sample ${full:.2f}; x1.25 = ${full*1.25:.2f}; cap ${MAX_COST:.2f}; "
              f"users kept {len(kept)}/{len(users)}; estimate for kept users ${estimate(kept, scale):.2f}; calls {calls}", flush=True)
        json.dump({"scale": scale, "estimate_full": full, "estimate_kept": estimate(kept, scale), "cap": MAX_COST, "users": kept, "calls": calls}, open(f"{LC}/estimate.json", "w"))
        users = kept
    if mode == "smoke":
        u = next(x for x in users if decisions(x, 0)); recs = []
        for n in (0, 3, 10):
            decs = decisions(u, n); recs.append(one(u, n, 0, decs[0], True))
        print("1. prompt accepted:", all(r["stop"] == "end_turn" for r in recs)); print("2. JSON parses with the right length:", not any(r["failed"] for r in recs))
        est_tok = [(group_info(u, n)[1] + group_info(u, n)[2]) for n in (0, 3, 10)]
        meas = [r["usage"]["input"] + r["usage"]["cw"] + r["usage"]["cr"] for r in recs]
        print("3. input tokens measured vs estimated (n=0,3,10):", meas, [round(x) for x in est_tok], "| output tokens", [r["usage"]["out"] for r in recs], f"| spent ${spent['usd']:.4f}")
        sc = float(np.sum(meas) / np.sum(est_tok)); json.dump({"scale": sc, "meas": meas, "est": est_tok, "out": [r["usage"]["out"] for r in recs]}, open(f"{LC}/scale.json", "w"))
        print(f"   measured / estimated token ratio = {sc:.3f} (stored; used to re-base the estimate)")
    if mode == "run":
        t0 = time.time(); recs = []
        with ThreadPoolExecutor(6) as ex:
            futs = [ex.submit(group, u, n) for n in NS for u in users]
            for k, f in enumerate(futs, 1):
                try: recs += f.result()
                except RuntimeError as e: print("STOP:", e, flush=True); break
                if k % 40 == 0: print(f"{k}/{len(futs)} groups, spent ${spent['usd']:.2f}, {time.time()-t0:.0f}s", flush=True)
        print(f"done: {len(recs)} records, spent ${spent['usd']:.2f}, stopped={spent['stopped']}", flush=True)
