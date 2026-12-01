"""Runs the Node tests for dist/voice-turns.js (turn detector and speech chunker) as part of the Python suite."""
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


class VoiceTurnsNodeTests(unittest.TestCase):
    def test_node_suites_pass(self):
        if not shutil.which("node"):
            self.skipTest("node not installed")
        files = sorted(str(p) for p in [*ROOT.glob("tests/js/*.test.cjs"), *ROOT.glob("tests/acceptance/*.test.cjs")])
        self.assertTrue(files)
        result = subprocess.run(["node", "--test", *files], cwd=ROOT, capture_output=True, text=True,
                                encoding="utf-8", errors="replace", timeout=60)  # Windows defaults to cp1252
        self.assertEqual(result.returncode, 0, result.stdout[-4000:] + result.stderr[-2000:])


if __name__ == "__main__":
    unittest.main()
