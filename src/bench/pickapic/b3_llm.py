"""bench3: (L) frontier vision LLM with the user's last n picks in context (PREREG section 3, 5, 6).

usage: python -I b3_llm.py <mode> [--max-cost 40]   mode: estimate | smoke | run
The API key is read from ~/.personify/anthropic_key inside call_api only; it is never printed, logged or exported.
"""
import base64, hashlib, io, json, os, sys, threading, time
from concurrent.futures import ThreadPoolExecutor
import numpy as np
from PIL import Image

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".."))
B3 = f"{ROOT}/data/bench3"; CACHE = f"{B3}/cache"; FEAT = f"{ROOT}/data/bench2/cache/feat"
MODEL, NS, T = "claude-sonnet-5-5", [0, 10, 50], 50
P_IN, P_W, P_R, P_OUT = 2.00, 2.50, 0.10, 10.00           # $/MTok, PREREG section 5
SYSTEM = ("You predict which of two AI-generated images a particular person prefers for a given text prompt. You are shown some of this "
          "person's past choices (prompt, two images, and which one they picked), then a new pair. Use the past choices to infer this person's "
          "taste and any habit (e.g. a preference for a side). Reply with only a JSON object {\"p_image0\": x}, where x is your probability, "
          "between 0.01 and 0.99, that the person picks Image 0 for the new pair.")
SCHEMA = {"type": "object", "properties": {"p_image0": {"type": "number"}}, "required": ["p_image0"], "additionalProperties": False}
sample = json.load(open(f"{B3}/sample.json"))
mc = None
for i, a in enumerate(sys.argv):
    if a == "--max-cost": mc = float(sys.argv[i + 1])
MAX_COST = mc if mc is not None else 40.0

_img = {}
def img_b64(rid, k):
    key = (rid, k)
    if key not in _img: _img[key] = base64.standard_b64encode(open(f"{CACHE}/img/{rid}_{k}.jpg", "rb").read()).decode()
    return _img[key]
def img_tokens(rid, k):
    w, h = Image.open(f"{CACHE}/img/{rid}_{k}.jpg").size; return w * h / 750
def caption(rid): return open(f"{CACHE}/cap/{rid}.txt").read()
_y = None
def label(rid):
    global _y
    if _y is None:
        r, y = np.load(f"{FEAT}/rid.npy"), np.load(f"{FEAT}/y.npy"); _y = dict(zip(r.tolist(), y.tolist()))
    return _y[rid]

def img_block(rid, k):
    return {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": img_b64(rid, k)}}
def pair_blocks(rid, head):
    return [{"type": "text", "text": f"{head}\nPrompt: {caption(rid)}\nImage 0:"}, img_block(rid, 0),
            {"type": "text", "text": "Image 1:"}, img_block(rid, 1)]
def build(user, n, i):
    """Request body for test item i (0..49) of user at checkpoint n. Deterministic; history oldest -> newest."""
    rids = sample["rids"][str(user)]; test = rids[200 + i]; past = rids[200 - n:200]
    content = []
    if n == 0: content.append({"type": "text", "text": "No past choices are available for this person."})
    for j, r in enumerate(past, 1):
        content += pair_blocks(r, f"Past choice {j} of {n}")
        content.append({"type": "text", "text": f"The person chose: Image {0 if label(r) == 1 else 1}"})
    if n: content[-1] = dict(content[-1], cache_control={"type": "ephemeral"})
    content += pair_blocks(test, "New pair")
    content.append({"type": "text", "text": "What is the probability that the person picks Image 0?"})
    return {"model": MODEL, "max_tokens": 300, "system": SYSTEM, "messages": [{"role": "user", "content": content}],
            "thinking": {"type": "between_tools"}, "output_config": {"format": {"type": "json_schema", "schema": SCHEMA}}}

# ── estimate (PREREG section 6; real thumbnail sizes) ─────────────────────
def est_group(user, n):
    rids = sample["rids"][str(user)]
    jt = lambda r: img_tokens(r, 0) + img_tokens(r, 1) + len(caption(r)) / 4 + 60
    hist = 200 + sum(jt(r) for r in rids[200 - n:200]); avg_test = np.mean([jt(r) for r in rids[200:250]])
    if n == 0: return T * ((hist + avg_test) * P_IN + 40 * P_OUT) / 1e6
    return (hist * P_W + avg_test * P_IN + 40 * P_OUT + (T - 1) * (hist * P_R + avg_test * P_IN + 40 * P_OUT)) / 1e6
def estimate(users):
    return sum(est_group(u, n) for u in users for n in NS)
def apply_cut(users, cap):
    users = list(users)
    while estimate(users) * 1.25 > cap:
        by = {}
        for u in users: by.setdefault(sample["fold"][str(u)], []).append(u)
        f = min(by, key=lambda k: (-len(by[k]), k)); users.remove(by[f][-1])
    return users

# ── API ───────────────────────────────────────────────────────────────────
_client = None
def call_api(body):
    global _client
    if _client is None:
        import anthropic
        key = open(os.path.expanduser("~/.personify/anthropic_key")).read().strip()
        _client = anthropic.Anthropic(api_key=key, max_retries=4)
    return _client.messages.create(**body)
def cost_of(u): return (u["input"] * P_IN + u["cw"] * P_W + u["cr"] * P_R + u["out"] * P_OUT) / 1e6
spent = {"usd": 0.0, "stopped": False}; lock = threading.Lock()
def one(user, n, i, first):
    body = build(user, n, i)
    h = hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()
    path = f"{CACHE}/resp/{h}.json"
    if os.path.exists(path): return dict(json.load(open(path)), from_cache=True)
    for attempt in range(2):                                     # one retry on unparseable / refusal / max_tokens
        with lock:
            if spent["usd"] + 0.06 > MAX_COST: spent["stopped"] = True; raise RuntimeError("cost cap reached")
        t = time.time(); r = call_api(body); dt = time.time() - t
        u = {"input": r.usage.input_tokens, "cw": r.usage.cache_creation_input_tokens or 0, "cr": r.usage.cache_read_input_tokens or 0, "out": r.usage.output_tokens}
        with lock: spent["usd"] += cost_of(u)
        p, ok = 0.5, False
        if r.stop_reason == "end_turn":
            try:
                txt = next(b.text for b in r.content if b.type == "text"); p = float(json.loads(txt)["p_image0"]); ok = p == p
            except Exception: ok = False
        if ok: break
    p = min(0.99, max(0.01, p)) if ok else 0.5
    rec = {"user": user, "n": n, "i": i, "rid": sample["rids"][str(user)][200 + i], "p": p, "failed": not ok, "stop": r.stop_reason, "usage": u,
           "usd": cost_of(u), "latency": dt, "first": first, "attempts": attempt + 1}
    os.makedirs(f"{CACHE}/resp", exist_ok=True); json.dump(rec, open(path + ".tmp", "w")); os.replace(path + ".tmp", path)
    return dict(rec, from_cache=False)
def group(user, n):
    out = [one(user, n, 0, True)]                                # first call alone: writes the history cache
    with ThreadPoolExecutor(8) as ex: out += list(ex.map(lambda i: one(user, n, i, False), range(1, T)))
    return out

if __name__ == "__main__":
    mode = sys.argv[1]; users = sample["users"]
    if mode in ("estimate", "run"):
        full = estimate(users); users = apply_cut(users, MAX_COST)
        print(f"estimate (real thumbnail sizes, cache-aware): full sample ${full:.2f}; x1.25 = ${full*1.25:.2f}; cap ${MAX_COST:.2f}; "
              f"users kept {len(users)}/60; estimate for kept users ${estimate(users):.2f}", flush=True)
        json.dump({"estimate_full": full, "estimate_kept": estimate(users), "cap": MAX_COST, "users": users}, open(f"{CACHE}/estimate.json", "w"))
    if mode == "smoke":
        u = users[0]; a = one(u, 10, 0, True); b = one(u, 10, 1, False); c = one(u, 0, 0, True)
        print(f"1. prompt accepted: {all(x['stop'] == 'end_turn' for x in (a, b, c))}")
        print(f"2. JSON parses: {not any(x['failed'] for x in (a, b, c))}")
        print(f"3. cache_read_input_tokens on 2nd call: {b['usage']['cr']}")
    if mode == "run":
        t0 = time.time(); recs = []
        with ThreadPoolExecutor(6) as ex:
            futs = [ex.submit(group, u, n) for n in NS for u in users]
            for k, f in enumerate(futs, 1):
                try: recs += f.result()
                except RuntimeError as e: print("STOP:", e, flush=True); break
                if k % 20 == 0: print(f"{k}/{len(futs)} groups, spent ${spent['usd']:.2f}, {time.time()-t0:.0f}s", flush=True)
        print(f"done: {len(recs)} records, spent ${spent['usd']:.2f}, stopped={spent['stopped']}", flush=True)
