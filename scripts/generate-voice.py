#!/usr/bin/env python3
"""Generate a WAV through a locally running VOICEVOX or AivisSpeech Engine."""

import argparse
import json
import os
import secrets
import stat
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

if os.environ.get("VIDEO_STUDIO_TEST_ROOT") or os.environ.get("VIDEO_STUDIO_DATA_DIR"):
    ROOT = Path(os.environ.get("VIDEO_STUDIO_TEST_ROOT") or os.environ["VIDEO_STUDIO_DATA_DIR"]).expanduser().resolve()
elif sys.platform == "darwin":
    ROOT = Path.home() / "Library" / "Application Support" / "Video Studio"
elif os.name == "nt":
    ROOT = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local")) / "Video Studio" / "Data"
else:
    ROOT = Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local" / "share")) / "video-studio"
ENGINES = {
    "voicevox": {"name": "VOICEVOX", "default_port": 50021},
    "aivis": {"name": "AivisSpeech", "default_port": 10101},
}
LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1"}
MAX_ENGINE_JSON_BYTES = 1024 * 1024
MAX_ENGINE_AUDIO_BYTES = 50 * 1024 * 1024


class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Keep requests on the explicitly selected loopback engine."""

    def redirect_request(self, request, response, code, message, headers, new_url):
        return None


class NoProxyHandler(urllib.request.ProxyHandler):
    """Override urllib's default proxy discovery with a fixed empty proxy map."""


def open_voice_audio_directory() -> int:
    """Pin a non-symlink assets/audio directory for descriptor-relative writes."""
    if (
        not hasattr(os, "O_DIRECTORY")
        or not hasattr(os, "O_NOFOLLOW")
        or any(
            function not in os.supports_dir_fd
            for function in (os.open, os.mkdir, os.rename, os.unlink, os.link)
        )
    ):
        raise ValueError("この環境では安全なdir_fdベースの音声出力に対応していません")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    root_fd = os.open(ROOT, flags)
    assets_fd = None
    try:
        try:
            os.mkdir("assets", mode=0o755, dir_fd=root_fd)
        except FileExistsError:
            pass
        assets_fd = os.open("assets", flags, dir_fd=root_fd)
        try:
            os.mkdir("audio", mode=0o755, dir_fd=assets_fd)
        except FileExistsError:
            pass
        return os.open("audio", flags, dir_fd=assets_fd)
    finally:
        os.close(root_fd)
        if assets_fd is not None:
            os.close(assets_fd)


def atomic_write_wav(destination: str, wav: bytes, directory_fd: int) -> None:
    """Write via a private descriptor-relative file, then atomically replace the destination."""
    descriptor = None
    temporary_name = f".{secrets.token_hex(16)}.tmp"
    try:
        descriptor = os.open(
            temporary_name,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
            0o600,
            dir_fd=directory_fd,
        )
        temporary_file = os.fdopen(descriptor, "wb")
        descriptor = None
        with temporary_file as output:
            output.write(wav)
            output.flush()
            os.fsync(output.fileno())
        os.rename(
            temporary_name,
            destination,
            src_dir_fd=directory_fd,
            dst_dir_fd=directory_fd,
        )
    finally:
        if descriptor is not None:
            os.close(descriptor)
        try:
            os.unlink(temporary_name, dir_fd=directory_fd)
        except FileNotFoundError:
            pass


def voice_output_name(output: str) -> str:
    """Validate a single audio output filename without resolving a mutable path."""
    if Path(output).name != output or Path(output).suffix.lower() != ".wav":
        raise ValueError("出力先はassets/audio/直下のWAVファイル名にしてください")
    return output


def open_bounded_audio(name: str, directory_fd: int, max_bytes: int = MAX_ENGINE_AUDIO_BYTES):
    """Open a bounded regular WAV without following a name replaced by a symlink."""
    name = voice_output_name(name)
    descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory_fd)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("生成結果が通常ファイルではありません")
        if info.st_size > max_bytes:
            raise ValueError(f"生成WAVが上限({max_bytes} bytes)を超えました")
        chunks = []
        remaining = info.st_size
        while remaining:
            chunk = os.read(descriptor, min(remaining, 1024 * 1024))
            if not chunk:
                raise ValueError("生成WAVのサイズが読み込み中に変わりました")
            chunks.append(chunk)
            remaining -= len(chunk)
        if os.fstat(descriptor).st_size != info.st_size:
            raise ValueError("生成WAVのサイズが読み込み中に変わりました")
        return descriptor, info, b"".join(chunks)
    except BaseException:
        os.close(descriptor)
        raise


def read_bounded_audio(name: str, directory_fd: int, max_bytes: int = MAX_ENGINE_AUDIO_BYTES) -> bytes:
    """Read a regular WAV through a no-follow descriptor relative to the pinned audio directory."""
    descriptor, _, wav = open_bounded_audio(name, directory_fd, max_bytes)
    os.close(descriptor)
    return wav


def validate_wav(wav: bytes) -> None:
    if (
        len(wav) < 44
        or wav[:4] != b"RIFF"
        or wav[8:12] != b"WAVE"
        or int.from_bytes(wav[4:8], "little") + 8 != len(wav)
    ):
        raise ValueError("生成結果が有効なWAVではありません。")


def publish_wav(temporary_name: str, final_name: str, directory_fd: int) -> int:
    """Validate and publish a temp WAV with descriptor-relative, no-follow operations."""
    temporary_name = voice_output_name(temporary_name)
    final_name = voice_output_name(final_name)
    descriptor, source_info, wav = open_bounded_audio(temporary_name, directory_fd)
    published = False
    try:
        validate_wav(wav)
        os.link(
            temporary_name,
            final_name,
            src_dir_fd=directory_fd,
            dst_dir_fd=directory_fd,
            follow_symlinks=False,
        )
        published = True
        final_fd = os.open(final_name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory_fd)
        try:
            final_info = os.fstat(final_fd)
            if (final_info.st_dev, final_info.st_ino) != (source_info.st_dev, source_info.st_ino):
                raise ValueError("生成WAVの公開中にファイル名が置き換わりました")
        finally:
            os.close(final_fd)
        os.unlink(temporary_name, dir_fd=directory_fd)
    except BaseException:
        if published:
            try:
                os.unlink(final_name, dir_fd=directory_fd)
            except OSError:
                pass
        raise
    finally:
        os.close(descriptor)
    return len(wav)


def wav_duration_frames(name: str, fps: float, directory_fd: int) -> int:
    wav = read_bounded_audio(name, directory_fd)
    validate_wav(wav)
    offset = 12
    byte_rate = 0
    data_bytes = 0
    while offset + 8 <= len(wav):
        chunk_size = int.from_bytes(wav[offset + 4 : offset + 8], "little")
        chunk_start = offset + 8
        if chunk_start + chunk_size > len(wav):
            raise ValueError("生成結果が有効なWAVではありません。")
        chunk_type = wav[offset : offset + 4]
        if chunk_type == b"fmt " and chunk_size >= 16:
            byte_rate = int.from_bytes(wav[chunk_start + 8 : chunk_start + 12], "little")
        if chunk_type == b"data":
            data_bytes = chunk_size
        offset = chunk_start + chunk_size + (chunk_size % 2)
    if byte_rate <= 0 or data_bytes <= 0:
        raise ValueError("生成結果が有効なWAVではありません。")
    return max(1, round((data_bytes / byte_rate) * fps))


def asset_operation(operation: str, temporary_name: str | None, final_name: str | None, asset_name: str | None, fps: float | None, payload: bytes) -> int:
    directory_fd = open_voice_audio_directory()
    try:
        if operation == "write":
            if not temporary_name:
                raise ValueError("WAV一時ファイル名が必要です")
            if len(payload) > MAX_ENGINE_AUDIO_BYTES:
                raise ValueError(f"生成WAVが上限({MAX_ENGINE_AUDIO_BYTES} bytes)を超えました")
            atomic_write_wav(voice_output_name(temporary_name), payload, directory_fd)
            print(json.dumps({"size": len(payload)}))
        elif operation == "publish":
            if not temporary_name or not final_name:
                raise ValueError("WAV一時・公開ファイル名が必要です")
            print(json.dumps({"size": publish_wav(temporary_name, final_name, directory_fd)}))
        elif operation == "duration":
            if not asset_name or fps is None or fps <= 0:
                raise ValueError("WAV名とfpsが必要です")
            print(json.dumps({"durationFrames": wav_duration_frames(asset_name, fps, directory_fd)}))
        elif operation == "remove":
            if not asset_name:
                raise ValueError("削除対象WAV名が必要です")
            try:
                os.unlink(voice_output_name(asset_name), dir_fd=directory_fd)
            except FileNotFoundError:
                pass
        else:
            raise ValueError("音声ファイル操作が不正です")
        return 0
    finally:
        os.close(directory_fd)


def engine_url(engine: str, value: str | None) -> str:
    """Validate a loopback-only URL for the selected engine."""
    info = ENGINES[engine]
    url = value or f"http://127.0.0.1:{info['default_port']}"
    try:
        parsed = urllib.parse.urlsplit(url)
        port = parsed.port
    except ValueError as error:
        raise ValueError(f"{info['name']} Engine URLが不正です: {error}") from error

    if (
        parsed.scheme != "http"
        or parsed.hostname not in LOCAL_HOSTS
        or port != info["default_port"]
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError(
            f"{info['name']} Engineはhttp://127.0.0.1:{info['default_port']}のloopback接続だけ利用できます"
        )
    return f"http://{parsed.netloc}"


def engine_opener() -> urllib.request.OpenerDirector:
    """Build an opener that ignores ambient proxies and rejects redirects."""
    return urllib.request.build_opener(
        NoProxyHandler({}), NoRedirectHandler()
    )


def request_engine(opener: urllib.request.OpenerDirector, request: urllib.request.Request, timeout: int, max_bytes: int = MAX_ENGINE_AUDIO_BYTES) -> bytes:
    with opener.open(request, timeout=timeout) as response:
        payload = response.read(max_bytes + 1)
        if len(payload) > max_bytes:
            raise ValueError(f"Engine応答が上限({max_bytes} bytes)を超えました")
        return payload


def parse_speakers(payload: bytes) -> list[tuple[str, str, int]]:
    """Return (speaker, style, id) rows from the compatible /speakers response."""
    value = json.loads(payload)
    if not isinstance(value, list):
        raise ValueError("Engineの話者一覧形式が不正です")
    rows = []
    for speaker in value:
        if not isinstance(speaker, dict) or not isinstance(speaker.get("styles"), list):
            raise ValueError("Engineの話者一覧形式が不正です")
        speaker_name = speaker.get("name")
        if not isinstance(speaker_name, str):
            raise ValueError("Engineの話者一覧形式が不正です")
        for style in speaker["styles"]:
            if not isinstance(style, dict) or not isinstance(style.get("id"), int) or not isinstance(style.get("name"), str):
                raise ValueError("Engineの話者スタイル形式が不正です")
            rows.append((speaker_name, style["name"], style["id"]))
    return rows


def list_speakers(opener: urllib.request.OpenerDirector, base: str, engine: str) -> int:
    name = ENGINES[engine]["name"]
    try:
        rows = parse_speakers(request_engine(opener, urllib.request.Request(f"{base}/speakers"), timeout=30, max_bytes=MAX_ENGINE_JSON_BYTES))
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, ValueError) as error:
        print(f"{name} Engineの話者一覧を取得できません。起動状態を確認してください: {error}", file=sys.stderr)
        return 1
    if not rows:
        print(f"{name} Engineに利用可能な話者スタイルがありません", file=sys.stderr)
        return 1
    for speaker, style, style_id in rows:
        print(f"{speaker} / {style}: {style_id}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("text", nargs="?", help="ナレーション原稿のテキストファイル")
    parser.add_argument("output", nargs="?", help="assets/audio/ 配下の出力WAV名")
    parser.add_argument("--engine", choices=ENGINES, default="aivis", help="利用するローカル音声Engine (default: aivis)")
    parser.add_argument("--style-id", type=int, help="話者スタイルID（--list-speakersで確認）")
    parser.add_argument("--engine-url", help="loopback上のEngine URL（既定ポート以外は利用できません）")
    parser.add_argument("--list-speakers", action="store_true", help="Engineの話者・スタイル名とIDを表示")
    parser.add_argument("--asset-operation", choices=("write", "publish", "duration", "remove"))
    parser.add_argument("--temporary-name")
    parser.add_argument("--final-name")
    parser.add_argument("--asset-name")
    parser.add_argument("--fps", type=float)
    args = parser.parse_args(argv)

    if args.asset_operation:
        try:
            return asset_operation(
                args.asset_operation,
                args.temporary_name,
                args.final_name,
                args.asset_name,
                args.fps,
                sys.stdin.buffer.read(MAX_ENGINE_AUDIO_BYTES + 1),
            )
        except ValueError as error:
            print(json.dumps({"error": str(error)}, ensure_ascii=False))
            return 2
        except OSError:
            print(json.dumps({"filesystemError": True}))
            return 1

    try:
        base = engine_url(args.engine, args.engine_url)
    except ValueError as error:
        parser.error(str(error))
    opener = engine_opener()
    if args.list_speakers:
        return list_speakers(opener, base, args.engine)
    if not args.text or not args.output:
        parser.error("原稿ファイルと出力WAV名を指定してください")
    if args.style_id is None:
        parser.error("--style-idが必要です（--list-speakersで話者スタイルを確認してください）")

    if args.text == "-":
        text = sys.stdin.read().strip()
    else:
        text_file = Path(args.text).expanduser().resolve()
        if not text_file.is_file():
            parser.error(f"原稿ファイルがありません: {text_file}")
        text = text_file.read_text(encoding="utf-8").strip()
    if not text:
        parser.error("原稿が空です")
    try:
        output_name = voice_output_name(args.output)
        audio_directory_fd = open_voice_audio_directory()
    except ValueError as error:
        parser.error(str(error))
    except OSError as error:
        parser.error(f"WAVの保存先を安全に開けません: {error}")
    query = urllib.parse.urlencode({"speaker": args.style_id, "text": text})
    try:
        try:
            request = urllib.request.Request(f"{base}/audio_query?{query}", method="POST")
            audio_query = request_engine(opener, request, timeout=30, max_bytes=MAX_ENGINE_JSON_BYTES)
            audio_query_json = json.loads(audio_query)
            if not isinstance(audio_query_json, dict):
                raise ValueError("Engineから音声クエリJSON以外の応答が返りました")
            request = urllib.request.Request(
                f"{base}/synthesis?speaker={args.style_id}",
                data=audio_query,
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            wav = request_engine(opener, request, timeout=300, max_bytes=MAX_ENGINE_AUDIO_BYTES)
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, ValueError) as error:
            name = ENGINES[args.engine]["name"]
            print(f"{name} Engineに接続できないか、応答形式が不正です。起動状態とstyle IDを確認してください: {error}", file=sys.stderr)
            return 1

        if not wav.startswith(b"RIFF") or b"WAVE" not in wav[:16]:
            print("EngineからWAV以外の応答が返りました", file=sys.stderr)
            return 1
        try:
            atomic_write_wav(output_name, wav, audio_directory_fd)
        except (OSError, ValueError) as error:
            print(f"WAVを書き込めません: {error}", file=sys.stderr)
            return 1
    finally:
        os.close(audio_directory_fd)
    print(f"生成しました: assets/audio/{output_name} ({len(wav)} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
