"""Sanity tests for bench5 numerics and the no-leak context rule. Run: data/bench5/cache/venv/bin/python -m pytest src/bench/instacart/test_instacart.py"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np, pandas as pd
from features import K, F, DZ, Ctx, UserPack, single_events, event
from models import softmax, valid_mask, brier, logloss, ece, pred_p, pred_e, pred_last, fit_g0

def test_softmax_masks_invalid_slots():
    nc = np.array([3]); m = valid_mask(nc); P = softmax(np.zeros((1, K + 1)), m)
    assert abs(P.sum() - 1) < 1e-9 and P[0, 5] == 0 and P[0, K] > 0

def test_brier_bounds_and_perfect():
    y = np.array([2]); P = np.zeros((1, K + 1)); P[0, 2] = 1
    assert brier(P, y)[0] == 0 and logloss(P, y)[0] < 1e-9
    P2 = np.zeros((1, K + 1)); P2[0, 3] = 1; assert abs(brier(P2, y)[0] - 2) < 1e-9

def test_ece_calibrated_is_zero():
    c = np.array([0.5] * 4); hit = np.array([1.0, 0.0, 1.0, 0.0]); assert ece(c, hit) < 1e-9

def _fake_user():
    # 4 orders; aisle 7 products 1,1,2 in orders 0,1,2; order 3 (the "window") buys product 2 alone
    rows = [(0, 1, 7, 1), (1, 1, 7, 1), (2, 2, 7, 1), (3, 2, 7, 1)]
    df = pd.DataFrame(rows, columns=["pos", "product_id", "aisle_id", "add_to_cart_order"]); df["day"] = df.pos * 7.0
    return df

class _Ctx:
    pop = np.ones(5); emb = np.eye(5, 8, dtype=np.float32); pca = np.zeros((5, 16), np.float32)
    aisle_pop_list = {7: np.array([3, 4, 1, 2])}; aisle_total = {7: 10.0}; aisle_nprod = {7: 4}; cov20 = {7: 1.0}

def test_context_excludes_the_event_order_and_later_orders():
    up = UserPack(_Ctx, _fake_user())
    X, p, cnt, nc, y, Z, cands = event(_Ctx, up, 0, 3, 3, 7, 2)      # history = orders 0..2, event in order 3
    assert cands[0] == 1 and cnt[0] == 2 and cnt[1] == 1                # product 1 bought twice, product 2 once, in history only
    X0 = event(_Ctx, up, 3, 3, 3, 7, 2)                                 # n = 0: empty context
    assert X0[2].sum() == 0 and X0[3] == 4                              # no counts; candidates are the aisle's popular list

def test_n0_baselines_equal_p():
    up = UserPack(_Ctx, _fake_user()); r = event(_Ctx, up, 3, 3, 3, 7, 2)
    S = dict(p=r[1][None], cnt=r[2][None], nc=np.array([r[3]]), X=r[0][None])
    assert np.allclose(pred_e(S, 1.0), pred_p(S)) and np.allclose(pred_last(S, 0.7), pred_p(S))

def test_leave_one_order_out_hides_own_order():
    up = UserPack(_Ctx, _fake_user()); r = event(_Ctx, up, 0, 3, 3, 7, 2, excl=2)
    assert r[6][0] == 1 and r[2][0] == 2 and r[2][1] == 0               # order 2 (product 2) excluded from the context
