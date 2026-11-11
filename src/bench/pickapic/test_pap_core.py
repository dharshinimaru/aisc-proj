import os, sys, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from pap_core import *

class Metrics(unittest.TestCase):
    def test_brier_acc_ece_by_hand(self):
        p = np.array([0.9, 0.1, 0.5, 0.5]); y = np.array([1, 0, 1, 0])
        self.assertAlmostEqual(brier(p, y), (0.01 + 0.01 + 0.25 + 0.25) / 4)
        self.assertAlmostEqual(accuracy(p, y), (1 + 1 + 0.5 + 0.5) / 4)       # p == 0.5 counts half
        self.assertAlmostEqual(ece(np.array([0.5, 0.5]), np.array([1, 0])), 0.0)
        self.assertAlmostEqual(ece(np.array([0.95, 0.95]), np.array([0, 0])), 0.95)

class Bootstrap(unittest.TestCase):
    def test_shared_resamples_and_interval(self):
        idx = boot_indices(50, 2000, seed=1)
        self.assertEqual(idx.shape, (2000, 50))
        np.testing.assert_array_equal(idx, boot_indices(50, 2000, seed=1))   # reproducible
        rng = np.random.default_rng(0)
        v = rng.normal(-0.5, 1.0, 50)
        m, lo, hi = boot_ci(v, idx)
        self.assertAlmostEqual(m, v.mean()); self.assertLess(lo, m); self.assertGreater(hi, m)
        z = np.zeros(50)
        self.assertEqual(boot_ci(z, idx), (0.0, 0.0, 0.0))

    def test_slope_per_doubling(self):
        ns = [10, 25, 50, 100, 200]
        d = np.array([[-0.01 * np.log2(n) for n in ns], [0.02 * np.log2(n) for n in ns], [0.3] * 5])
        np.testing.assert_allclose(slope_per_doubling(d, ns), [-0.01, 0.02, 0.0], atol=1e-12)

class Logistic(unittest.TestCase):
    def test_platt_recovers_parameters(self):
        rng = np.random.default_rng(1)
        s = rng.normal(0, 2, 40000); y = (rng.random(40000) < sigmoid(0.6 * s - 0.4)).astype(float)
        a, b = fit_ab(s, y)
        self.assertAlmostEqual(a, 0.6, delta=0.05); self.assertAlmostEqual(b, -0.4, delta=0.05)

    def test_fit_ab_with_offset(self):
        rng = np.random.default_rng(2)
        s = rng.normal(0, 1, 30000); off = rng.normal(0, 1, 30000)
        y = (rng.random(30000) < sigmoid(1.5 * s + 0.3 + off)).astype(float)
        a, b = fit_ab(s, y, offset=off)
        self.assertAlmostEqual(a, 1.5, delta=0.08); self.assertAlmostEqual(b, 0.3, delta=0.08)

    def test_fit_v_is_ridge_map(self):
        rng = np.random.default_rng(3)
        Z = rng.normal(0, 1, (400, 5)); true = np.array([1.5, -1.0, 0, 0, 0.5])
        y = (rng.random(400) < sigmoid(Z @ true)).astype(float)
        v, ok = fit_v(Z, np.zeros(400), y, tau2=100.0)
        self.assertTrue(ok); np.testing.assert_allclose(v, true, atol=0.4)
        small, _ = fit_v(Z, np.zeros(400), y, tau2=1e-4)                        # tiny prior variance → shrinks to 0
        self.assertLess(np.abs(small).max(), 0.05)
        zero, ok0 = fit_v(np.zeros((0, 5)), np.zeros(0), np.zeros(0), 1.0)      # no data → prior mean
        self.assertTrue(ok0); np.testing.assert_array_equal(zero, np.zeros(5))

    def test_fit_v_gradient_matches_numeric(self):
        rng = np.random.default_rng(4)
        Z = rng.normal(0, 1, (30, 4)); y = (rng.random(30) < 0.5).astype(float); off = rng.normal(0, 1, 30)
        v, _ = fit_v(Z, off, y, 0.5)
        # at the optimum the gradient of the objective is ~0
        m = (2 * y - 1) * (off + Z @ v)
        grad = Z.T @ (-(2 * y - 1) * sigmoid(-m)) + v / 0.5
        self.assertLess(np.abs(grad).max(), 1e-3)

class EmpiricalBayes(unittest.TestCase):
    def _users(self, tau, n_users=40, n=120, d=6, seed=5):
        rng = np.random.default_rng(seed); out = []
        for _ in range(n_users):
            Z = rng.normal(0, 1, (n, d)); s = rng.normal(0, 1, n)
            v = tau * rng.normal(0, 1, d)
            y = (rng.random(n) < sigmoid(0.8 * s - 0.2 + Z @ v)).astype(float)
            out.append({"Z": Z, "s": s, "y": y})
        return out

    def test_picks_a_large_tau_when_users_really_differ_and_a_small_one_when_they_do_not(self):
        grid = [1e-4, 1e-2, 1e-1, 1.0]
        big = fit_eb(self._users(tau=1.2), 1.0, 0.0, grid, rounds=3)
        none = fit_eb(self._users(tau=0.0), 1.0, 0.0, grid, rounds=3)
        self.assertGreaterEqual(big["tau2"], 0.1)
        self.assertLessEqual(none["tau2"], 1e-2)
        self.assertAlmostEqual(big["a"], 0.8, delta=0.25)

if __name__ == "__main__":
    unittest.main()
