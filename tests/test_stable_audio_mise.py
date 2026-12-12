import contextlib
import builtins
import importlib.util
import io
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "mise" / "scripts" / "stable-audio-mlx.py"
SPEC = importlib.util.spec_from_file_location("stable_audio_mlx", SCRIPT)
module = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(module)


class StableAudioMiseTests(unittest.TestCase):
    def test_unsupported_os_is_rejected_before_install(self):
        with patch.object(module.sys, "platform", "linux"), self.assertRaisesRegex(RuntimeError, "Apple Silicon"):
            module.check_platform()

    def test_old_macos_is_rejected(self):
        with patch.object(module.sys, "platform", "darwin"), patch.object(module.platform, "machine", return_value="arm64"), patch.object(module.platform, "mac_ver", return_value=("14.7.0", "", "")), self.assertRaisesRegex(RuntimeError, "macOS 15"):
            module.check_platform()

    def test_status_reports_missing_install_without_download(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"STABLE_AUDIO_TEST_ROOT": directory}):
            output = io.StringIO()
            with contextlib.redirect_stdout(output), patch.object(module.subprocess, "run", side_effect=AssertionError("status must not run downloads")):
                self.assertEqual(module.status(), 0)
            self.assertIn("未導入", output.getvalue())

    def test_installed_upstream_script_uses_scripts_directory(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"STABLE_AUDIO_TEST_ROOT": directory}):
            source = Path(directory) / "source" / "optimized" / "mlx" / "scripts" / "sa3_mlx.py"
            source.parent.mkdir(parents=True)
            source.touch()
            python = Path(directory) / ".venv" / "bin" / "python"
            python.parent.mkdir(parents=True)
            python.touch()
            self.assertEqual(module.require_install(), (Path(directory), python, source))

    def test_failed_model_acquisition_is_recoverable(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"STABLE_AUDIO_TEST_ROOT": directory}):
            root = Path(directory)
            checkout = root / "source"
            weights = checkout / "optimized" / "mlx" / "scripts" / "weights.py"
            weights.parent.mkdir(parents=True)
            weights.write_text("hf_hub_download(repo_id=REPO_ID, filename=hf_filename)")
            (root / ".venv" / "bin").mkdir(parents=True)
            (root / ".venv" / "bin" / "python").touch()
            failed = subprocess.CalledProcessError(1, "install.py")
            calls = []

            def run(args, **kwargs):
                calls.append(args)
                if any("install.py" in str(argument) for argument in args):
                    raise failed

            with patch.object(module, "check_platform"), patch.object(builtins, "input", return_value="DOWNLOAD"), patch.object(module.subprocess, "check_output", return_value=module.UPSTREAM_COMMIT), patch.object(module.subprocess, "run", side_effect=run):
                with self.assertRaisesRegex(RuntimeError, "取得に失敗"):
                    module.install()
            self.assertIn(module.MODEL_REVISION, weights.read_text())
            self.assertTrue(any(any("install.py" in str(argument) for argument in args) for args in calls))


if __name__ == "__main__":
    unittest.main()
