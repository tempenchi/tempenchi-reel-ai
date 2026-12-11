import importlib.util
import json
import threading
import tempfile
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock
from urllib.error import HTTPError


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "generate-voice.py"
SPEC = importlib.util.spec_from_file_location("generate_voice", SCRIPT)
generate_voice = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(generate_voice)


class BoundedEngineResponseTests(unittest.TestCase):
    def test_rejects_oversized_response_after_reading_only_limit_plus_one(self):
        response = mock.Mock()
        response.read.return_value = b"x" * 11
        opener = mock.Mock()
        context = mock.MagicMock()
        context.__enter__.return_value = response
        opener.open.return_value = context

        with self.assertRaisesRegex(ValueError, "上限"):
            generate_voice.request_engine(opener, mock.Mock(), timeout=1, max_bytes=10)

        response.read.assert_called_once_with(11)


class AtomicVoiceWriteTests(unittest.TestCase):
    @staticmethod
    def valid_wav():
        return b"RIFF" + (36).to_bytes(4, "little") + b"WAVE" + b"\0" * 32

    def test_pinned_directory_and_temp_replacement_are_safe_and_bounded(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory).resolve()
            audio = root / "assets/audio"
            audio.mkdir(parents=True)
            outside = root / "outside"
            outside.mkdir()
            temp_name = ".voice-race.wav"
            (audio / temp_name).write_bytes(self.valid_wav())
            (outside / "victim.wav").write_bytes(b"outside")
            with mock.patch.object(generate_voice, "ROOT", root):
                pinned_fd = generate_voice.open_voice_audio_directory()
            try:
                replaced_name = ".voice-replaced.wav"
                (audio / replaced_name).write_bytes(self.valid_wav())
                real_open = generate_voice.os.open

                def replace_name_after_open(name, *args, **kwargs):
                    descriptor = real_open(name, *args, **kwargs)
                    if name == replaced_name:
                        (audio / replaced_name).unlink()
                        (audio / replaced_name).symlink_to(outside / "victim.wav")
                    return descriptor

                with mock.patch.object(generate_voice.os, "open", side_effect=replace_name_after_open):
                    self.assertEqual(
                        generate_voice.read_bounded_audio(replaced_name, pinned_fd), self.valid_wav()
                    )
                with self.assertRaises(OSError):
                    generate_voice.publish_wav(replaced_name, "voice-replaced.wav", pinned_fd)
                self.assertFalse((audio / "voice-replaced.wav").exists())

                link_race_name = ".voice-link-race.wav"
                (audio / link_race_name).write_bytes(self.valid_wav())
                real_link = generate_voice.os.link

                def replace_name_before_link(source, destination, *args, **kwargs):
                    (audio / source).unlink()
                    (audio / source).symlink_to(outside / "victim.wav")
                    return real_link(source, destination, *args, **kwargs)

                with mock.patch.object(generate_voice.os, "link", side_effect=replace_name_before_link):
                    with self.assertRaises(OSError):
                        generate_voice.publish_wav(link_race_name, "voice-link-race.wav", pinned_fd)
                self.assertFalse((audio / "voice-link-race.wav").exists())
                self.assertEqual((outside / "victim.wav").read_bytes(), b"outside")

                moved_audio = root / "assets/audio-pinned"
                audio.rename(moved_audio)
                audio.symlink_to(outside, target_is_directory=True)
                final_name = "voice-race.wav"
                generate_voice.publish_wav(temp_name, final_name, pinned_fd)
                self.assertEqual((moved_audio / final_name).read_bytes(), self.valid_wav())
                self.assertFalse((outside / final_name).exists())

                (moved_audio / temp_name).symlink_to(outside / "victim.wav")
                with self.assertRaises(OSError):
                    generate_voice.read_bounded_audio(temp_name, pinned_fd)

                (moved_audio / "large.wav").write_bytes(b"x" * 11)
                with mock.patch.object(generate_voice.os, "read", side_effect=AssertionError("read exceeded size check")):
                    with self.assertRaisesRegex(ValueError, "上限"):
                        generate_voice.read_bounded_audio("large.wav", pinned_fd, max_bytes=10)
                self.assertEqual((outside / "victim.wav").read_bytes(), b"outside")
            finally:
                generate_voice.os.close(pinned_fd)

    def test_failed_temp_unlink_rolls_back_published_file_and_keeps_error(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            directory = Path(temporary_directory)
            temp_name = ".voice-unlink.wav"
            final_name = "voice-unlink.wav"
            (directory / temp_name).write_bytes(self.valid_wav())
            directory_fd = generate_voice.os.open(directory, generate_voice.os.O_RDONLY)
            original_unlink = OSError("injected temp unlink failure")
            real_unlink = generate_voice.os.unlink

            def fail_temp_unlink(name, *args, **kwargs):
                if name == temp_name:
                    raise original_unlink
                return real_unlink(name, *args, **kwargs)

            try:
                with mock.patch.object(generate_voice.os, "unlink", side_effect=fail_temp_unlink):
                    with self.assertRaises(OSError) as raised:
                        generate_voice.publish_wav(temp_name, final_name, directory_fd)
            finally:
                generate_voice.os.close(directory_fd)

            self.assertIs(raised.exception, original_unlink)
            self.assertFalse((directory / final_name).exists())
            self.assertTrue((directory / temp_name).exists())

    def test_writes_without_following_predictable_tmp_symlink(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            directory = Path(temporary_directory)
            destination = directory / "speech.wav"
            sidecar = destination.with_suffix(".wav.tmp")
            outside = directory / "outside.wav"
            outside.write_bytes(b"unchanged")
            sidecar.symlink_to(outside)

            with mock.patch.object(generate_voice.os, "fsync", wraps=generate_voice.os.fsync) as fsync:
                directory_fd = generate_voice.os.open(directory, generate_voice.os.O_RDONLY)
                try:
                    generate_voice.atomic_write_wav(destination.name, b"RIFF-generated-WAVE", directory_fd)
                finally:
                    generate_voice.os.close(directory_fd)

            self.assertEqual(destination.read_bytes(), b"RIFF-generated-WAVE")
            self.assertEqual(outside.read_bytes(), b"unchanged")
            self.assertTrue(sidecar.is_symlink())
            fsync.assert_called_once()

    def test_cleans_random_temporary_file_when_atomic_replace_fails(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            directory = Path(temporary_directory)
            destination = directory / "speech.wav"
            directory_fd = generate_voice.os.open(directory, generate_voice.os.O_RDONLY)
            try:
                with mock.patch.object(generate_voice.os, "rename", side_effect=OSError("replace failed")):
                    with self.assertRaisesRegex(OSError, "replace failed"):
                        generate_voice.atomic_write_wav(destination.name, b"RIFF-generated-WAVE", directory_fd)
            finally:
                generate_voice.os.close(directory_fd)

            self.assertEqual(list(directory.iterdir()), [])


class EngineSelectionTests(unittest.TestCase):
    def test_direct_generator_replaces_output_symlink_without_following_it(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory).resolve()
            assets = root / "assets"
            audio = assets / "audio"
            assets.mkdir()
            audio.mkdir()
            outside = root.parent / f"{root.name}-outside.wav"
            outside.write_bytes(b"unchanged")
            text_path = root / "narration.txt"
            text_path.write_text("Hello", encoding="utf-8")
            (audio / "speech.wav").symlink_to(outside)
            with mock.patch.object(generate_voice, "ROOT", root):
                opener = mock.Mock()
                opener.open.side_effect = [
                    mock.MagicMock(__enter__=lambda self: self, __exit__=lambda *args: None, read=lambda size=-1: b"{}"),
                    mock.MagicMock(__enter__=lambda self: self, __exit__=lambda *args: None, read=lambda size=-1: b"RIFF" + b"0" * 4 + b"WAVE" + b"audio"),
                ]
                with mock.patch.object(generate_voice, "engine_opener", return_value=opener):
                    self.assertEqual(
                        generate_voice.main(
                            ["--engine", "voicevox", str(text_path), "speech.wav", "--style-id", "1"]
                        ),
                        0,
                    )
            self.assertEqual(outside.read_bytes(), b"unchanged")
            self.assertFalse((audio / "speech.wav").is_symlink())
            self.assertTrue((audio / "speech.wav").read_bytes().startswith(b"RIFF"))
            outside.unlink()

    def test_direct_generator_rejects_symlink_audio_root(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory).resolve()
            assets = root / "assets"
            outside = root / "outside"
            assets.mkdir()
            outside.mkdir()
            (assets / "audio").symlink_to(outside, target_is_directory=True)
            text_path = root / "narration.txt"
            text_path.write_text("Hello", encoding="utf-8")
            with mock.patch.object(generate_voice, "ROOT", root):
                with self.assertRaises(SystemExit):
                    generate_voice.main(["--style-id", "1", str(text_path), "speech.wav"])
            self.assertEqual(list(outside.iterdir()), [])

    def test_concurrent_audio_root_symlink_swap_cannot_redirect_output(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory).resolve()
            audio = root / "assets/audio"
            audio.mkdir(parents=True)
            moved_audio = root / "assets/audio-pinned"
            outside = root / "outside"
            outside.mkdir()
            text_path = root / "narration.txt"
            text_path.write_text("Hello", encoding="utf-8")
            wav = b"RIFF" + b"0" * 4 + b"WAVE" + b"audio"

            class Response:
                def __init__(self, body):
                    self.body = body

                def __enter__(self):
                    return self

                def __exit__(self, *_):
                    return None

                def read(self, size=-1):
                    return self.body[:size]

            class SwappingOpener:
                calls = 0

                def open(self, request, timeout):
                    self.calls += 1
                    if self.calls == 1:
                        return Response(b"{}")
                    audio.rename(moved_audio)
                    audio.symlink_to(outside, target_is_directory=True)
                    return Response(wav)

            with mock.patch.object(generate_voice, "ROOT", root), mock.patch.object(
                generate_voice, "engine_opener", return_value=SwappingOpener()
            ):
                result = generate_voice.main(
                    ["--engine", "voicevox", str(text_path), "narration.wav", "--style-id", "2"]
                )

            self.assertEqual(result, 0)
            self.assertEqual((moved_audio / "narration.wav").read_bytes(), wav)
            self.assertFalse((outside / "narration.wav").exists())
            self.assertTrue(audio.is_symlink())

    def test_engine_urls_are_loopback_and_use_the_engine_default_port(self):
        self.assertEqual(
            generate_voice.engine_url("voicevox", None), "http://127.0.0.1:50021"
        )
        self.assertEqual(
            generate_voice.engine_url("aivis", None), "http://127.0.0.1:10101"
        )
        self.assertEqual(
            generate_voice.engine_url("voicevox", "http://localhost:50021"),
            "http://localhost:50021",
        )
        for url in (
            "https://127.0.0.1:50021",
            "http://192.168.1.10:50021",
            "http://127.0.0.1:10101",
            "http://user@127.0.0.1:50021",
            "http://127.0.0.1:50021/",
            "http://127.0.0.1:50021/path",
            "http://127.0.0.1:50021?query=1",
            "http://127.0.0.1:50021#fragment",
            "http://127.0.0.1:99999",
        ):
            with self.subTest(url=url), self.assertRaises(ValueError):
                generate_voice.engine_url("voicevox", url)

    def test_engine_opener_ignores_environment_proxies(self):
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"ok")

            def log_message(self, *_):
                pass

        server = HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with mock.patch.dict(
                "os.environ",
                {
                    "http_proxy": "http://127.0.0.1:1",
                    "HTTP_PROXY": "http://127.0.0.1:1",
                    "no_proxy": "",
                    "NO_PROXY": "",
                },
            ):
                with generate_voice.engine_opener().open(
                    f"http://127.0.0.1:{server.server_port}/", timeout=2
                ) as response:
                    self.assertEqual(response.read(), b"ok")
        finally:
            server.shutdown()
            thread.join(timeout=2)
            server.server_close()

    def test_redirect_handler_rejects_redirects(self):
        self.assertIsNone(
            generate_voice.NoRedirectHandler().redirect_request(
                None, None, 302, "Found", {}, "http://example.com/"
            )
        )

    def test_engine_opener_does_not_forward_redirects(self):
        target_hits = []

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path == "/redirect":
                    self.send_response(302)
                    self.send_header("Location", f"http://127.0.0.1:{self.server.server_port}/target")
                    self.end_headers()
                else:
                    target_hits.append(self.path)
                    self.send_response(200)
                    self.end_headers()

            def log_message(self, *_):
                pass

        server = HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with self.assertRaises(HTTPError):
                generate_voice.engine_opener().open(
                    f"http://127.0.0.1:{server.server_port}/redirect", timeout=2
                )
        finally:
            server.shutdown()
            thread.join(timeout=2)
            server.server_close()
        self.assertEqual(target_hits, [])

    def test_speakers_are_rendered_with_style_ids(self):
        class Response:
            def __enter__(self):
                return self

            def __exit__(self, *_):
                return None

            def read(self, size=-1):
                return json.dumps(
                    [{"name": "四国めたん", "styles": [{"name": "ノーマル", "id": 2}]}]
                ).encode()[:size]

        opener = mock.Mock()
        opener.open.return_value = Response()
        with mock.patch("builtins.print") as print_line:
            result = generate_voice.list_speakers(
                opener, "http://127.0.0.1:50021", "voicevox"
            )
        self.assertEqual(result, 0)
        print_line.assert_called_once_with("四国めたん / ノーマル: 2")
        self.assertEqual(opener.open.call_args.args[0].full_url, "http://127.0.0.1:50021/speakers")

    def test_voicevox_synthesizes_to_audio_assets(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory).resolve()
            text_path = root / "narration.txt"
            text_path.write_text("こんにちは", encoding="utf-8")
            expected_wav = b"RIFF" + b"0" * 4 + b"WAVE" + b"audio"

            class Response:
                def __init__(self, body):
                    self.body = body

                def __enter__(self):
                    return self

                def __exit__(self, *_):
                    return None

                def read(self, size=-1):
                    return self.body[:size]

            class Opener:
                def __init__(self):
                    self.requests = []

                def open(self, request, timeout):
                    self.requests.append((request, timeout))
                    if request.full_url.startswith("http://127.0.0.1:50021/audio_query"):
                        return Response(b'{"accent_phrases": []}')
                    if request.full_url == "http://127.0.0.1:50021/synthesis?speaker=2":
                        return Response(expected_wav)
                    raise AssertionError(f"Unexpected request: {request.full_url}")

            opener = Opener()
            with mock.patch.object(generate_voice, "ROOT", root), mock.patch.object(
                generate_voice, "engine_opener", return_value=opener
            ):
                result = generate_voice.main(
                    ["--engine", "voicevox", str(text_path), "narration.wav", "--style-id", "2"]
                )

            output = root / "assets/audio/narration.wav"
            self.assertEqual(result, 0)
            self.assertEqual(output.read_bytes(), expected_wav)
            self.assertEqual(len(opener.requests), 2)
            self.assertEqual(opener.requests[1][0].data, b'{"accent_phrases": []}')

    def test_bad_engine_response_does_not_overwrite_existing_wav(self):
        class Response:
            def __init__(self, body):
                self.body = body

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return None

            def read(self, size=-1):
                return self.body[:size]

        for response_bodies in ((b"not json",), (b"{}", b"not wav")):
            with self.subTest(response_bodies=response_bodies), tempfile.TemporaryDirectory() as temporary_directory:
                root = Path(temporary_directory).resolve()
                text_path = root / "narration.txt"
                text_path.write_text("こんにちは", encoding="utf-8")
                output = root / "assets/audio/narration.wav"
                output.parent.mkdir(parents=True)
                output.write_bytes(b"existing")

                opener = mock.Mock()
                opener.open.side_effect = [Response(body) for body in response_bodies]
                with mock.patch.object(generate_voice, "ROOT", root), mock.patch.object(
                    generate_voice, "engine_opener", return_value=opener
                ), mock.patch("builtins.print"):
                    result = generate_voice.main(
                        ["--engine", "voicevox", str(text_path), "narration.wav", "--style-id", "2"]
                    )

                self.assertEqual(result, 1)
                self.assertEqual(output.read_bytes(), b"existing")

    def test_existing_aivis_cli_default_remains_compatible(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory).resolve()
            text_path = root / "narration.txt"
            text_path.write_text("こんにちは", encoding="utf-8")
            wav = b"RIFF" + b"0" * 4 + b"WAVE" + b"audio"

            class Response:
                def __init__(self, body):
                    self.body = body

                def __enter__(self):
                    return self

                def __exit__(self, *_):
                    return None

                def read(self, size=-1):
                    return self.body[:size]

            class Opener:
                def __init__(self):
                    self.urls = []

                def open(self, request, timeout):
                    self.urls.append(request.full_url)
                    if request.full_url.startswith("http://127.0.0.1:10101/audio_query"):
                        return Response(b"{}")
                    if request.full_url == "http://127.0.0.1:10101/synthesis?speaker=5":
                        return Response(wav)
                    raise AssertionError(f"Unexpected request: {request.full_url}")

            opener = Opener()
            with mock.patch.object(generate_voice, "ROOT", root), mock.patch.object(
                generate_voice, "engine_opener", return_value=opener
            ), mock.patch("builtins.print"):
                result = generate_voice.main([str(text_path), "narration.wav", "--style-id", "5"])
            self.assertEqual(result, 0)
            self.assertTrue((root / "assets/audio/narration.wav").exists())
            self.assertEqual(opener.urls[0].split("/audio_query", 1)[0], "http://127.0.0.1:10101")


if __name__ == "__main__":
    unittest.main()
