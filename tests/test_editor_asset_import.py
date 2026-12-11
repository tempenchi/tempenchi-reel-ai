import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
HELPER = REPOSITORY_ROOT / "scripts" / "editor-asset-import.py"


class EditorAssetImportTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        (self.root / "assets" / "incoming").mkdir(parents=True)

    def tearDown(self):
        self.temp.cleanup()

    def import_asset(self, folder, name, payload, expected_size=None, commit=True):
        return subprocess.run(
            [
                sys.executable,
                str(HELPER),
                "--root",
                str(self.root),
                "--folder",
                folder,
                "--name",
                name,
                "--size",
                str(len(payload) if expected_size is None else expected_size),
            ],
            input=payload + (b"\x01" if commit else b""),
            capture_output=True,
            check=False,
        )

    def test_publishes_complete_files_with_no_clobber_numbering(self):
        first = self.import_asset("assets/incoming", "scene.png", b"first")
        second = self.import_asset("assets/incoming", "scene.png", b"second")
        self.assertEqual(first.returncode, 0, first.stderr.decode())
        self.assertEqual(second.returncode, 0, second.stderr.decode())
        self.assertEqual(json.loads(first.stdout), {"asset": "assets/incoming/scene.png"})
        self.assertEqual(json.loads(second.stdout), {"asset": "assets/incoming/scene (2).png"})
        self.assertEqual((self.root / "assets/incoming/scene.png").read_bytes(), b"first")
        self.assertEqual((self.root / "assets/incoming/scene (2).png").read_bytes(), b"second")
        self.assertEqual(sorted(os.listdir(self.root / "assets/incoming")), ["scene (2).png", "scene.png"])

    def test_removes_uncommitted_temporary_file_after_size_mismatch(self):
        result = self.import_asset(
            "assets/incoming", "partial.png", b"short", expected_size=20, commit=False
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(os.listdir(self.root / "assets/incoming"), [])

    def test_rejects_symlink_destination_and_unsupported_format(self):
        outside = self.root / "outside"
        outside.mkdir()
        (self.root / "assets" / "linked").symlink_to(outside, target_is_directory=True)
        unsafe = self.import_asset("assets/linked", "secret.png", b"payload")
        unsupported = self.import_asset("assets/incoming", "clip.avi", b"payload")
        self.assertEqual(unsafe.returncode, 4)
        self.assertEqual(unsupported.returncode, 5)
        self.assertEqual(list(outside.iterdir()), [])
        self.assertEqual(os.listdir(self.root / "assets/incoming"), [])


if __name__ == "__main__":
    unittest.main()
