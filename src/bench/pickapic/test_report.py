import os, sys, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from report import verdict, NS

def users(n_users, effect, seed=0, noise=0.002):
    """effect(n) = true mean ΔBrier(g−g0) at checkpoint n; g0 Brier fixed at 0.25."""
    rng = np.random.default_rng(seed); out = []
    for _ in range(n_users):
        jit = {n: rng.normal(0, noise) for n in NS}          # independent noise at every checkpoint, as in real data
        out.append({"user": 0, "fold": 0, "n": {str(n): {p: {"brier": 0.25 + ((effect(n) + jit[n]) if p == "g" else 0.0), "ece": 0.0, "acc": 0.5}
                                                  for p in ("z", "pos", "f", "g0", "g")} for n in NS}})
    return out

class Verdict(unittest.TestCase):
    def test_passes_when_every_level_beats_g0_and_the_gap_widens(self):
        v = verdict(users(300, lambda n: -0.004 * np.log2(n + 1)))
        self.assertTrue(v["passes"]); self.assertTrue(all(t["ok"] for t in v["per_n"].values())); self.assertTrue(v["widening"]["ok"])

    def test_fails_when_the_gap_is_constant_even_though_g_beats_g0_everywhere(self):
        v = verdict(users(300, lambda n: -0.01 if n >= 10 else 0.0))
        self.assertTrue(all(t["ok"] for t in v["per_n"].values()))
        self.assertFalse(v["widening"]["ok"]); self.assertFalse(v["passes"])

    def test_fails_when_one_required_level_does_not_exclude_zero(self):
        v = verdict(users(300, lambda n: {0: 0, 10: -0.02, 25: -0.02, 50: -0.02, 100: -0.02, 200: 0.0}[n]))
        self.assertFalse(v["per_n"][200]["ok"]); self.assertFalse(v["passes"])

    def test_fails_when_g_equals_g0(self):
        v = verdict(users(300, lambda n: 0.0, noise=0.0))
        self.assertFalse(v["passes"])

    def test_fails_when_personal_is_worse(self):
        self.assertFalse(verdict(users(300, lambda n: 0.003 * np.log2(n + 1)))["passes"])

if __name__ == "__main__":
    unittest.main()
