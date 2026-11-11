import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The Pick-a-Pic benchmark's numerics are Python (NumPy/SciPy). Its unit tests run here when the benchmark venv exists
// (data/bench2/cache/venv, created per data/bench2/PREREG.md); on a fresh clone without it they are skipped.
const py = join("data", "bench2", "cache", "venv", "bin", "python");
const have = existsSync(py);

describe.skipIf(!have)("Pick-a-Pic benchmark (Python)", () => {
  for (const file of ["test_pap_core.py", "test_report.py"]) {
    it(`${file} passes`, () => {
      const out = execFileSync(py, ["-I", join("src", "bench", "pickapic", file)], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      expect(out).toBeDefined(); // unittest exits non-zero on failure, which execFileSync turns into a throw
    });
  }
});
