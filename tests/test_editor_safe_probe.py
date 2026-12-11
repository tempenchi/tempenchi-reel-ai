import importlib.util
import io
import json
import os
import shutil
import stat
import subprocess
import tempfile
import unittest
import wave
from pathlib import Path
from unittest import mock


REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
HELPER_PATH = REPOSITORY_ROOT / "scripts" / "editor-safe-probe.py"
SPEC = importlib.util.spec_from_file_location("editor_safe_probe", HELPER_PATH)
assert SPEC and SPEC.loader
editor_safe_probe = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(editor_safe_probe)


def fingerprint(file_stat):
    return editor_safe_probe._stat_fingerprint(file_stat)


class SecureAssetOpenTests(unittest.TestCase):
    def setUp(self):
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary_directory.name)
        self.assets = self.root / "assets"
        self.nested = self.assets / "nested"
        self.nested.mkdir(parents=True)
        self.asset = self.nested / "clip.mp4"
        self.asset.write_bytes(b"video data")
        self.outside = self.root / "outside"
        self.outside.mkdir()
        (self.outside / "clip.mp4").write_bytes(b"outside data")

    def tearDown(self):
        self.temporary_directory.cleanup()

    def test_opens_allowlisted_asset_relative_to_pinned_directories(self):
        file_fd, file_stat = editor_safe_probe.open_asset_fd(
            str(self.root), "assets/nested/clip.mp4"
        )
        try:
            self.assertTrue(stat.S_ISREG(file_stat.st_mode))
            self.assertEqual(os.read(file_fd, 64), b"video data")
        finally:
            os.close(file_fd)

    def test_rejects_symlink_in_any_asset_component(self):
        linked_directory = self.assets / "linked"
        linked_directory.symlink_to(self.outside, target_is_directory=True)
        linked_file = self.assets / "linked-file.mp4"
        linked_file.symlink_to(self.outside / "clip.mp4")

        for asset in ("assets/linked/clip.mp4", "assets/linked-file.mp4"):
            with self.subTest(asset=asset):
                with self.assertRaises(editor_safe_probe.SafeProbeError) as raised:
                    editor_safe_probe.open_asset_fd(str(self.root), asset)
                self.assertEqual(raised.exception.exit_code, editor_safe_probe.EXIT_UNSAFE)

        outside_fingerprint = fingerprint(os.stat(self.outside / "clip.mp4"))
        with mock.patch.object(editor_safe_probe, "run_ffprobe") as ffprobe:
            with self.assertRaises(editor_safe_probe.SafeProbeError):
                editor_safe_probe.run_asset_operation(
                    str(self.root),
                    "assets/linked-file.mp4",
                    "probe",
                    outside_fingerprint,
                    io.BytesIO(),
                )
        ffprobe.assert_not_called()

        moved_assets = self.root / "assets-original"
        self.assets.rename(moved_assets)
        self.assets.symlink_to(self.outside, target_is_directory=True)
        with self.assertRaises(editor_safe_probe.SafeProbeError) as raised:
            editor_safe_probe.open_asset_fd(str(self.root), "assets/clip.mp4")
        self.assertEqual(raised.exception.exit_code, editor_safe_probe.EXIT_UNSAFE)

    def test_rejects_invalid_or_unsupported_paths(self):
        for asset in (
            "../outside/clip.mp4",
            "assets/../outside/clip.mp4",
            "assets//clip.mp4",
            "assets/nested%2Fclip.mp4",
            "assets/nested/clip?version=1.mp4",
            "assets/nested/clip#frame.mp4",
            "file:///tmp/clip.mp4",
            "assets/nested/clip.avi",
        ):
            with self.subTest(asset=asset):
                with self.assertRaises(editor_safe_probe.SafeProbeError):
                    editor_safe_probe.open_asset_fd(str(self.root), asset)

    def test_verify_mode_checks_expected_fingerprint_without_running_ffprobe(self):
        expected_stat = os.stat(self.asset)
        output = io.BytesIO()
        with mock.patch.object(editor_safe_probe, "run_ffprobe") as ffprobe:
            editor_safe_probe.run_asset_operation(
                str(self.root),
                "assets/nested/clip.mp4",
                "verify",
                fingerprint(expected_stat),
                output,
            )
        ffprobe.assert_not_called()
        self.assertEqual(output.getvalue(), b"")

        with self.assertRaises(editor_safe_probe.SafeProbeError) as raised:
            editor_safe_probe.run_asset_operation(
                str(self.root),
                "assets/nested/clip.mp4",
                "verify",
                {**fingerprint(expected_stat), "inode": "0"},
                output,
            )
        self.assertEqual(raised.exception.exit_code, editor_safe_probe.EXIT_CHANGED)

    def test_probe_mode_rejects_file_mutation_during_ffprobe(self):
        expected_stat = os.stat(self.asset)

        def mutate_file(_fd, _stdout):
            with self.asset.open("ab") as output:
                output.write(b"changed")

        with mock.patch.object(editor_safe_probe, "run_ffprobe", side_effect=mutate_file):
            with self.assertRaises(editor_safe_probe.SafeProbeError) as raised:
                editor_safe_probe.run_asset_operation(
                    str(self.root),
                    "assets/nested/clip.mp4",
                    "probe",
                    fingerprint(expected_stat),
                    io.BytesIO(),
                )
        self.assertEqual(raised.exception.exit_code, editor_safe_probe.EXIT_CHANGED)

    def test_thumbnail_mode_uses_the_pinned_asset_fd_and_rejects_mutation(self):
        expected_stat = os.stat(self.asset)
        with mock.patch.object(editor_safe_probe, "run_thumbnail") as thumbnail:
            editor_safe_probe.run_asset_operation(
                str(self.root),
                "assets/nested/clip.mp4",
                "thumbnail",
                fingerprint(expected_stat),
                frame=1.5,
                output_file="thumbnail.jpg",
            )
        self.assertEqual(thumbnail.call_args.args[1:], (1.5, "thumbnail.jpg"))

        def mutate_file(_fd, _frame, _output):
            with self.asset.open("ab") as output:
                output.write(b"changed")

        with mock.patch.object(editor_safe_probe, "run_thumbnail", side_effect=mutate_file):
            with self.assertRaises(editor_safe_probe.SafeProbeError) as raised:
                editor_safe_probe.run_asset_operation(
                    str(self.root),
                    "assets/nested/clip.mp4",
                    "thumbnail",
                    fingerprint(os.stat(self.asset)),
                    frame=1.5,
                    output_file="thumbnail.jpg",
                )
        self.assertEqual(raised.exception.exit_code, editor_safe_probe.EXIT_CHANGED)

    @unittest.skipUnless(shutil.which("ffprobe"), "ffprobe is not installed")
    def test_ffprobe_reads_a_wav_through_the_inherited_fd_protocol(self):
        audio_file = self.assets / "narration.wav"
        with wave.open(str(audio_file), "wb") as audio:
            audio.setnchannels(1)
            audio.setsampwidth(2)
            audio.setframerate(8000)
            audio.writeframes(b"\0\0" * 8000)

        with tempfile.TemporaryFile() as output:
            editor_safe_probe.run_asset_operation(
                str(self.root),
                "assets/narration.wav",
                "probe",
                fingerprint(os.stat(audio_file)),
                output,
            )
            output.seek(0)
            probe_result = json.loads(output.read().decode("utf-8"))

        self.assertAlmostEqual(float(probe_result["format"]["duration"]), 1.0, places=2)
        self.assertTrue(any(stream["codec_type"] == "audio" for stream in probe_result["streams"]))

    @unittest.skipUnless(shutil.which("ffprobe"), "ffprobe is not installed")
    def test_ffprobe_reads_svg_dimensions_without_duration_through_the_fd(self):
        image_file = self.assets / "cover.svg"
        image_file.write_text(
            '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80">'
            '<rect width="120" height="80" fill="red"/></svg>',
            encoding="utf-8",
        )

        with tempfile.TemporaryFile() as output:
            editor_safe_probe.run_asset_operation(
                str(self.root),
                "assets/cover.svg",
                "probe",
                fingerprint(os.stat(image_file)),
                output,
            )
            output.seek(0)
            probe_result = json.loads(output.read().decode("utf-8"))

        image_stream = next(
            stream for stream in probe_result["streams"] if stream["codec_type"] == "video"
        )
        self.assertEqual((image_stream["width"], image_stream["height"]), (120, 80))
        self.assertNotIn("duration", probe_result["format"])


    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg is not installed")
    def test_video_proxy_keeps_multiple_supported_audio_streams_and_allows_no_audio(self):
        source = self.assets / "proxy-input.mov"
        generated = subprocess.run(
            [
                "ffmpeg", "-hide_banner", "-loglevel", "error",
                "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=24:duration=1",
                "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
                "-f", "lavfi", "-i", "sine=frequency=880:duration=1",
                "-map", "0:v", "-map", "1:a", "-map", "2:a",
                "-c:v", "mpeg4", "-c:a:0", "aac", "-c:a:1", "pcm_s16le",
                "-y", str(source),
            ],
            capture_output=True,
            timeout=20,
        )
        self.assertEqual(generated.returncode, 0, generated.stderr.decode(errors="replace"))

        def proxy_streams(asset):
            target = self.root / "proxy-output.mp4"
            with target.open("wb") as output:
                editor_safe_probe.run_asset_operation(
                    str(self.root), asset, "proxy", fingerprint(os.stat(self.root / asset)), output
                )
            result = subprocess.run(
                ["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,codec_name", "-of", "json", str(target)],
                capture_output=True,
                check=True,
                timeout=10,
            )
            target.unlink()
            return json.loads(result.stdout)["streams"]

        streams = proxy_streams("assets/proxy-input.mov")
        self.assertEqual([stream["codec_type"] for stream in streams], ["video", "audio", "audio"])
        self.assertTrue(all(stream["codec_name"] == "aac" for stream in streams[1:]))

        video_only = self.assets / "video-only.mp4"
        generated = subprocess.run(
            [
                "ffmpeg", "-hide_banner", "-loglevel", "error",
                "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=24:duration=1",
                "-c:v", "mpeg4", "-y", str(video_only),
            ],
            capture_output=True,
            timeout=20,
        )
        self.assertEqual(generated.returncode, 0, generated.stderr.decode(errors="replace"))
        streams = proxy_streams("assets/video-only.mp4")
        self.assertEqual([stream["codec_type"] for stream in streams], ["video"])

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg is not installed")
    def test_video_proxy_ignores_an_audio_stream_without_a_codec_definition(self):
        source = self.assets / "unidentified-audio.mov"
        generated = subprocess.run(
            [
                "ffmpeg", "-hide_banner", "-loglevel", "error",
                "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=24:duration=1",
                "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
                "-f", "lavfi", "-i", "sine=frequency=880:duration=1",
                "-map", "0:v", "-map", "1:a", "-map", "2:a",
                "-c:v", "mpeg4", "-c:a", "aac", "-y", str(source),
            ],
            capture_output=True,
            timeout=20,
        )
        self.assertEqual(generated.returncode, 0, generated.stderr.decode(errors="replace"))
        original = source.read_bytes()
        contents = original
        audio_description = [index for index in range(len(contents)) if contents.startswith(b"stsd", index)][2]
        contents = bytearray(contents[:audio_description] + contents[audio_description:].replace(b"mp4a", b"zzzz"))
        decoder_config = contents.find(b"\x04\x80\x80\x80\x17@", audio_description)
        self.assertGreater(decoder_config, 0)
        contents[decoder_config + 5] = 0x99
        source.write_bytes(contents)
        probe = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,codec_name", "-of", "json", str(source)],
            capture_output=True,
            check=True,
            timeout=10,
        )
        source_streams = json.loads(probe.stdout)["streams"]
        self.assertEqual(source_streams[2]["codec_type"], "audio")
        self.assertNotIn("codec_name", source_streams[2])

        target = self.root / "unidentified-audio-proxy.mp4"
        with target.open("wb") as output:
            editor_safe_probe.run_asset_operation(
                str(self.root),
                "assets/unidentified-audio.mov",
                "proxy",
                fingerprint(os.stat(source)),
                output,
            )
        probe = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,codec_name", "-of", "json", str(target)],
            capture_output=True,
            check=True,
            timeout=10,
        )
        proxy_streams = json.loads(probe.stdout)["streams"]
        self.assertEqual([stream["codec_type"] for stream in proxy_streams], ["video", "audio"])
        self.assertEqual(proxy_streams[1]["codec_name"], "aac")

        unusable_only = self.assets / "unusable-audio-only.mov"
        contents = bytearray(original)
        descriptions = [index for index in range(len(contents)) if contents.startswith(b"stsd", index)]
        for audio_description in descriptions[1:]:
            contents[audio_description:] = contents[audio_description:].replace(b"mp4a", b"zzzz")
            decoder_config = contents.find(b"\x04\x80\x80\x80\x17@", audio_description)
            self.assertGreater(decoder_config, 0)
            contents[decoder_config + 5] = 0x99
        unusable_only.write_bytes(contents)
        streams = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,codec_name", "-of", "json", str(unusable_only)],
            capture_output=True,
            check=True,
            timeout=10,
        )
        self.assertTrue(all("codec_name" not in stream for stream in json.loads(streams.stdout)["streams"][1:]))
        target = self.root / "unusable-audio-only-proxy.mp4"
        with target.open("wb") as output:
            editor_safe_probe.run_asset_operation(
                str(self.root),
                "assets/unusable-audio-only.mov",
                "proxy",
                fingerprint(os.stat(unusable_only)),
                output,
            )
        probe = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,codec_name", "-of", "json", str(target)],
            capture_output=True,
            check=True,
            timeout=10,
        )
        self.assertEqual([stream["codec_type"] for stream in json.loads(probe.stdout)["streams"]], ["video"])

    def test_proxy_conversion_failure_keeps_a_safe_actionable_diagnostic(self):
        with tempfile.TemporaryFile() as output:
            with self.assertRaises(editor_safe_probe.SafeProbeError) as raised:
                editor_safe_probe.run_asset_operation(
                    str(self.root),
                    "assets/nested/clip.mp4",
                    "proxy",
                    fingerprint(os.stat(self.asset)),
                    output,
                )
        self.assertEqual(raised.exception.exit_code, editor_safe_probe.EXIT_PROBE_FAILED)
        self.assertIn("ffmpeg: input media data is invalid", str(raised.exception))
        self.assertNotIn(str(self.asset), str(raised.exception))

    def test_proxy_drains_bounded_stderr_without_mixing_it_into_binary_stdout(self):
        fake_bin = self.root / "fake-bin"
        fake_bin.mkdir()
        fake_ffmpeg = fake_bin / "ffmpeg"
        fake_ffmpeg.write_text(
            "#!/usr/bin/env python3\n"
            "import sys\n"
            "sys.stdout.buffer.write(b'\\x00mp4-bytes')\n"
            "sys.stderr.buffer.write(b'x' * 1000000 + b'\\nInvalid data found when processing input\\n')\n"
            "sys.exit(1)\n",
            encoding="utf-8",
        )
        fake_ffmpeg.chmod(0o700)
        original_path = os.environ.get("PATH", "")
        file_fd = os.open(self.asset, os.O_RDONLY)
        try:
            with tempfile.TemporaryFile() as output:
                with mock.patch.dict(os.environ, {"PATH": f"{fake_bin}:{original_path}"}):
                    with self.assertRaises(editor_safe_probe.SafeProbeError) as raised:
                        editor_safe_probe.run_video_proxy(file_fd, output)
                output.seek(0)
                self.assertEqual(output.read(), b"\x00mp4-bytes")
        finally:
            os.close(file_fd)
        self.assertEqual(
            str(raised.exception),
            "ffmpeg could not generate a video proxy; ffmpeg: input media data is invalid",
        )


if __name__ == "__main__":
    unittest.main()
