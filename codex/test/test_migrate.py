import json
import pathlib
import subprocess
import sys
import tempfile
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parents[1] / "migrate.py"


class MigrationTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="codex-memory-migration-")
        self.root = pathlib.Path(self.tmp.name)
        self.source = self.root / "pi memory"
        self.target = self.root / "shared memory"
        (self.source / "daily").mkdir(parents=True)
        (self.source / "MEMORY.md").write_text("synthetic fact", encoding="utf-8")
        (self.source / "daily" / "2026-11-04.md").write_text("synthetic progress", encoding="utf-8")

    def tearDown(self):
        self.tmp.cleanup()

    def run_script(self, *flags, target=None):
        return subprocess.run(
            [sys.executable, str(SCRIPT), "--source", str(self.source), "--target", str(target or self.target), *flags],
            capture_output=True, text=True, encoding="utf-8", timeout=10,
        )

    def test_preview_is_readonly(self):
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["files"], 2)
        self.assertFalse(self.target.exists())

    def test_apply_requires_paused_pi(self):
        result = self.run_script("--apply")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.target.exists())

    def test_copy_verifies_every_file_and_preserves_source(self):
        result = self.run_script("--apply", "--pi-paused")
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(report["status"], "copied_verified")
        for file in self.source.rglob("*"):
            if file.is_file():
                self.assertEqual(file.read_bytes(), (self.target / file.relative_to(self.source)).read_bytes())

    def test_existing_target_is_never_overwritten(self):
        self.target.mkdir()
        marker = self.target / "MEMORY.md"
        marker.write_text("keep newer data", encoding="utf-8")
        result = self.run_script("--apply", "--pi-paused")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(marker.read_text(), "keep newer data")

    def test_nested_target_is_rejected(self):
        result = self.run_script("--apply", "--pi-paused", target=self.source / "nested")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.source / "nested").exists())


if __name__ == "__main__":
    unittest.main()
