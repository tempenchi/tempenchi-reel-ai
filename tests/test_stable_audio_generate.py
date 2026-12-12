import hashlib
import importlib.util
import json
import subprocess
import tempfile
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

SCRIPT_DIRECTORY = Path(__file__).resolve().parents[1] / "mise" / "scripts"
import sys

sys.path.insert(0, str(SCRIPT_DIRECTORY))
SPEC = importlib.util.spec_from_file_location("stable_audio_generate", SCRIPT_DIRECTORY / "stable-audio-generate.py")
module = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(module)


class StableAudioGenerateTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.source = self.root / "runtime" / "optimized" / "mlx" / "scripts" / "sa3_mlx.py"
        self.source.parent.mkdir(parents=True)
        self.source.touch()
        self.weights = self.source.parent.parent / "models" / "mlx"
        self.weights.mkdir(parents=True)
        for files in module.MODEL_FILES.values():
            for name in files:
                (self.weights / name).touch(exist_ok=True)
        self.runtime = (Path("/runtime/python"), self.source)

    def tearDown(self):
        self.temp.cleanup()

    def args(self, model="sm-music", kind="bgm", output="assets/music/test.wav", duration=1, seed=42):
        return SimpleNamespace(kind=kind, prompt=" quiet piano ", duration=duration, model=model, seed=seed, output=output)

    def runner(self, duration=1):
        def run(command, **kwargs):
            if command[0] == "ffprobe":
                return subprocess.CompletedProcess(command, 0, json.dumps({
                    "format": {"duration": str(duration)},
                    "streams": [{"codec_type": "audio", "codec_name": "pcm_s16le", "sample_rate": "44100", "channels": 2}],
                }), "")
            self.assertEqual(kwargs["env"]["HF_HUB_OFFLINE"], "1")
            self.assertEqual(command[command.index("--seed") + 1], "42")
            with wave.open(command[command.index("--out") + 1], "wb") as output:
                output.setnchannels(2)
                output.setsampwidth(2)
                output.setframerate(44100)
                output.writeframes(b"\0" * (44100 * 2 * 2 * duration))
            return subprocess.CompletedProcess(command, 0, "", "")

        return run

    def test_each_model_generates_a_reusable_wav_and_sidecar(self):
        for model, kind, folder in (("medium", "bgm", "music"), ("sm-music", "bgm", "music"), ("sm-sfx", "sfx", "audio")):
            with self.subTest(model=model):
                relative = f"assets/{folder}/{model}.wav"
                args = self.args(model=model, kind=kind, output=relative)
                output, sidecar, digest = module.generate(args, self.root, self.runtime, self.runner())
                wav_path = self.root / output
                metadata_path = self.root / sidecar
                metadata = json.loads(metadata_path.read_text())
                self.assertTrue(wav_path.is_file())
                self.assertEqual(metadata["kind"], kind)
                self.assertEqual(metadata["model"], model)
                self.assertEqual(metadata["seed"], 42)
                self.assertEqual(metadata["prompt"], "quiet piano")
                self.assertEqual(metadata["sha256"], hashlib.sha256(wav_path.read_bytes()).hexdigest())
                self.assertEqual(metadata["sha256"], digest)
                self.assertTrue(metadata["ai_disclosure_required"])
                self.assertEqual(metadata["licenses"][0]["confirmation_status"], "not_recorded")

    def test_rejects_invalid_type_path_duration_and_seed(self):
        for args in (
            self.args(model="sm-sfx", kind="bgm"),
            self.args(output="../assets/music/out.wav"),
            self.args(output="/tmp/out.wav"),
            self.args(output="assets/audio/out.wav"),
            self.args(duration=121),
            self.args(seed=-1),
        ):
            with self.subTest(args=args), self.assertRaises(ValueError):
                module.validate_options(args)

    def test_existing_output_is_never_overwritten(self):
        output = self.root / "assets/music/already.wav"
        output.parent.mkdir(parents=True)
        output.write_bytes(b"keep")
        with self.assertRaises(FileExistsError):
            module.generate(self.args(output="assets/music/already.wav"), self.root, self.runtime, self.runner())
        self.assertEqual(output.read_bytes(), b"keep")
        self.assertEqual(list(output.parent.iterdir()), [output])

    def test_existing_sidecar_prevents_wav_publication(self):
        sidecar = self.root / "assets/music/already.json"
        sidecar.parent.mkdir(parents=True)
        sidecar.write_text("keep")
        with self.assertRaises(FileExistsError):
            module.generate(self.args(output="assets/music/already.wav"), self.root, self.runtime, self.runner())
        self.assertEqual(sidecar.read_text(), "keep")
        self.assertEqual(list(sidecar.parent.iterdir()), [sidecar])

    def test_replacing_old_assets_temp_path_cannot_truncate_outside_sentinel(self):
        sentinel = self.root / "outside.wav"
        sentinel.write_bytes(b"keep this file intact")
        vulnerable_path = self.root / "assets/music/.test.wav.attack.tmp.wav"
        used_private_path = []

        def replace_during_generation(command, **kwargs):
            if command[0] == "ffprobe":
                return subprocess.CompletedProcess(command, 0, json.dumps({
                    "format": {"duration": "1"},
                    "streams": [{"codec_type": "audio", "codec_name": "pcm_s16le", "sample_rate": "44100", "channels": 2}],
                }), "")
            self.assertEqual(kwargs["env"]["HF_HUB_OFFLINE"], "1")
            output_path = Path(command[command.index("--out") + 1])
            used_private_path.append(output_path)
            self.assertNotEqual(output_path.parent, vulnerable_path.parent)
            self.assertEqual(output_path.parent.stat().st_mode & 0o777, 0o700)
            vulnerable_path.parent.mkdir(parents=True, exist_ok=True)
            try:
                vulnerable_path.unlink()
            except FileNotFoundError:
                pass
            vulnerable_path.symlink_to(sentinel)
            try:
                with wave.open(str(output_path), "wb") as output:
                    output.setnchannels(2)
                    output.setsampwidth(2)
                    output.setframerate(44100)
                    output.writeframes(b"\0" * (44100 * 2 * 2))
            finally:
                vulnerable_path.unlink()
            return subprocess.CompletedProcess(command, 0, "", "")

        with patch.object(module.secrets, "token_hex", return_value="attack"):
            module.generate(self.args(), self.root, self.runtime, replace_during_generation)
        self.assertEqual(sentinel.read_bytes(), b"keep this file intact")
        self.assertEqual(len(used_private_path), 1)
        self.assertTrue((self.root / "assets/music/test.wav").is_file())

    def test_symlinked_asset_directory_is_rejected(self):
        outside = self.root / "outside"
        outside.mkdir()
        (self.root / "assets").symlink_to(outside, target_is_directory=True)
        with self.assertRaises(OSError):
            module.generate(self.args(), self.root, self.runtime, self.runner())

    def test_bad_probe_or_failed_generation_leaves_no_outputs(self):
        def bad_probe(command, **kwargs):
            if command[0] == "ffprobe":
                return subprocess.CompletedProcess(command, 1, "", "invalid")
            with wave.open(command[command.index("--out") + 1], "wb") as output:
                output.setnchannels(2)
                output.setsampwidth(2)
                output.setframerate(44100)
                output.writeframes(b"\0" * 44100 * 4)
            return subprocess.CompletedProcess(command, 0, "", "")

        with self.assertRaisesRegex(ValueError, "ffprobe"):
            module.generate(self.args(), self.root, self.runtime, bad_probe)
        self.assertEqual(list((self.root / "assets/music").iterdir()), [])

        def failed(command, **kwargs):
            return subprocess.CompletedProcess(command, 1, "", "model error")

        with self.assertRaisesRegex(RuntimeError, "model error"):
            module.generate(self.args(output="assets/music/failed.wav"), self.root, self.runtime, failed)
        self.assertEqual(list((self.root / "assets/music").iterdir()), [])

    def test_missing_weights_fail_without_calling_model(self):
        (self.weights / "dit_medium_f16.npz").unlink()
        with patch.object(module.subprocess, "run", side_effect=AssertionError("model should not run")):
            with self.assertRaisesRegex(ValueError, "not installed"):
                module.generate(self.args(model="medium"), self.root, self.runtime)


if __name__ == "__main__":
    unittest.main()
