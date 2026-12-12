#!/usr/bin/env python3
"""Generate a licensed-model Stable Audio WAV through the installed MLX runtime."""

import argparse
import hashlib
import importlib.util
import json
import os
import secrets
import stat
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

_MANAGER_SPEC = importlib.util.spec_from_file_location("stable_audio_mlx", Path(__file__).with_name("stable-audio-mlx.py"))
_MANAGER = importlib.util.module_from_spec(_MANAGER_SPEC)
_MANAGER_SPEC.loader.exec_module(_MANAGER)
MODEL_REVISION = _MANAGER.MODEL_REVISION
SOURCE_REVISION = _MANAGER.UPSTREAM_COMMIT
check_platform = _MANAGER.check_platform
require_install = _MANAGER.require_install

MODELS = {
    "medium": {"dit": "medium", "decoder": "same-l", "kind": "bgm", "maximum": 380},
    "sm-music": {"dit": "sm-music", "decoder": "same-s", "kind": "bgm", "maximum": 120},
    "sm-sfx": {"dit": "sm-sfx", "decoder": "same-s", "kind": "sfx", "maximum": 120},
}
MODEL_FILES = {
    "medium": ("dit_medium_f16.npz", "same_l_decoder_f32.npz", "same_l_encoder_f32.npz", "t5gemma_f16.npz"),
    "sm-music": ("dit_sm-music_f16.npz", "same_s_decoder_f32.npz", "same_s_encoder_f32.npz", "t5gemma_f16.npz"),
    "sm-sfx": ("dit_sm-sfx_f16.npz", "same_s_decoder_f32.npz", "same_s_encoder_f32.npz", "t5gemma_f16.npz"),
}
LICENSES = [
    {
        "name": "Stability AI Community License",
        "url": f"https://huggingface.co/stabilityai/stable-audio-3-optimized/blob/{MODEL_REVISION}/LICENSE.md",
        "version": "2024-07-05",
        "confirmation_status": "not_recorded",
    },
    {
        "name": "Google Gemma Terms",
        "url": "https://ai.google.dev/gemma/terms",
        "version": "2026-04-01",
        "confirmation_status": "not_recorded",
    },
]
MAX_PROMPT_BYTES = 16 * 1024
MAX_SEED = 2**31 - 1


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--kind", required=True, choices=("bgm", "sfx"))
    parser.add_argument("--prompt", required=True)
    parser.add_argument("--duration", required=True, type=float)
    parser.add_argument("--model", required=True, choices=MODELS)
    parser.add_argument("--seed", required=True, type=int)
    parser.add_argument("--output", required=True)
    return parser.parse_args(argv)


def validate_options(args):
    prompt = args.prompt.strip()
    if not prompt or len(prompt.encode("utf-8")) > MAX_PROMPT_BYTES:
        raise ValueError(f"prompt must be 1..{MAX_PROMPT_BYTES} UTF-8 bytes")
    model = MODELS[args.model]
    if args.kind != model["kind"]:
        raise ValueError(f"model {args.model} is only valid for {model['kind']}")
    if not 0 < args.duration <= model["maximum"]:
        raise ValueError(f"duration must be greater than 0 and at most {model['maximum']} seconds for {args.model}")
    if not 0 <= args.seed <= MAX_SEED:
        raise ValueError(f"seed must be between 0 and {MAX_SEED}")
    prefix = "assets/music/" if args.kind == "bgm" else "assets/audio/"
    output = args.output
    if (
        not isinstance(output, str)
        or not output.startswith(prefix)
        or output.count("/") != 2
        or "\\" in output
        or any(ord(character) < 32 for character in output)
    ):
        raise ValueError(f"output must be a relative WAV path directly under {prefix}")
    filename = output[len(prefix) :]
    if (
        len(filename) > 128
        or not filename.lower().endswith(".wav")
        or not filename[0:1].isalnum()
        or any(character not in "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._ -" for character in filename)
    ):
        raise ValueError("output filename must be a simple .wav filename")
    return prompt, prefix.split("/")[1], filename


def open_output_directory(root: Path, directory: str) -> int:
    if not hasattr(os, "O_NOFOLLOW") or any(function not in os.supports_dir_fd for function in (os.open, os.mkdir, os.link, os.unlink)):
        raise ValueError("this platform does not support safe descriptor-relative audio output")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    root_fd = os.open(root, flags)
    assets_fd = None
    try:
        try:
            os.mkdir("assets", mode=0o755, dir_fd=root_fd)
        except FileExistsError:
            pass
        assets_fd = os.open("assets", flags, dir_fd=root_fd)
        try:
            os.mkdir(directory, mode=0o755, dir_fd=assets_fd)
        except FileExistsError:
            pass
        return os.open(directory, flags, dir_fd=assets_fd)
    finally:
        os.close(root_fd)
        if assets_fd is not None:
            os.close(assets_fd)


def write_temp(directory_fd: int, name: str, payload: bytes):
    descriptor = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory_fd)
    try:
        with os.fdopen(descriptor, "wb") as output:
            output.write(payload)
            output.flush()
            os.fsync(output.fileno())
            info = os.fstat(output.fileno())
    except BaseException:
        try:
            os.unlink(name, dir_fd=directory_fd)
        except OSError:
            pass
        raise
    return info


def read_regular_file(directory_fd: int, name: str) -> tuple[bytes, os.stat_result]:
    descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory_fd)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("generated output is not a regular file")
        chunks = []
        while chunk := os.read(descriptor, 1024 * 1024):
            chunks.append(chunk)
        after = os.fstat(descriptor)
        if (info.st_dev, info.st_ino, info.st_size) != (after.st_dev, after.st_ino, after.st_size):
            raise ValueError("generated output changed while it was being read")
        return b"".join(chunks), info
    finally:
        os.close(descriptor)


def probe_wav(path: Path, duration: float, runner=subprocess.run):
    result = runner(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name,sample_rate,channels", "-of", "json", str(path)],
        check=False,
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        raise ValueError(f"ffprobe rejected the generated WAV: {result.stderr.strip()}")
    try:
        details = json.loads(result.stdout)
        audio = [stream for stream in details["streams"] if stream.get("codec_type") == "audio"]
        actual = float(details["format"]["duration"])
    except (KeyError, TypeError, ValueError, json.JSONDecodeError) as error:
        raise ValueError("ffprobe returned invalid WAV metadata") from error
    if len(audio) != 1 or audio[0].get("codec_name") != "pcm_s16le" or audio[0].get("sample_rate") != "44100" or audio[0].get("channels") != 2:
        raise ValueError("generated output must be 44.1 kHz stereo PCM WAV")
    if abs(actual - duration) > 1 / 44100:
        raise ValueError(f"generated WAV duration {actual} does not match requested {duration}")
    return actual


def generate(args, root: Path, runtime=None, runner=subprocess.run):
    prompt, directory, filename = validate_options(args)
    if runtime is None:
        check_platform()
        _, python, source = require_install()
    else:
        python, source = runtime
    weights = source.parent.parent / "models" / "mlx"
    missing = [name for name in MODEL_FILES[args.model] if not (weights / name).is_file()]
    if missing:
        raise ValueError(f"weights for {args.model} are not installed: {', '.join(missing)}; run `mise run music install` and choose this model")

    directory_fd = open_output_directory(root, directory)
    nonce = secrets.token_hex(16)
    temporary_wav = f".{filename}.{nonce}.publish.tmp.wav"
    temporary_json = f".{filename}.{nonce}.tmp.json"
    metadata_name = f"{filename[:-4]}.json"
    temporary_wav_created = False
    temporary_json_created = False
    published_audio = False
    published_audio_identity = None
    try:
        try:
            os.stat(filename, dir_fd=directory_fd, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise FileExistsError(f"output already exists: {args.output}")
        try:
            os.stat(metadata_name, dir_fd=directory_fd, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise FileExistsError(f"metadata already exists: {metadata_name}")
        environment = {**os.environ, "HF_HUB_OFFLINE": "1", "HF_HUB_DISABLE_TELEMETRY": "1"}
        # The upstream writer reopens --out by pathname, so its pathname must stay outside the shared assets directory.
        with tempfile.TemporaryDirectory(prefix="stable-audio-generate-") as private_directory:
            private_path = Path(private_directory)
            private_info = os.stat(private_path, follow_symlinks=False)
            parent_info = os.stat(private_path.parent, follow_symlinks=False)
            if (
                not stat.S_ISDIR(private_info.st_mode)
                or private_info.st_uid != os.geteuid()
                or private_info.st_mode & 0o077
                or parent_info.st_mode & 0o022 and not parent_info.st_mode & stat.S_ISVTX
            ):
                raise ValueError("no safe private temporary directory is available")
            private_fd = os.open(private_path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                held_private_info = os.fstat(private_fd)
                if (private_info.st_dev, private_info.st_ino) != (held_private_info.st_dev, held_private_info.st_ino):
                    raise ValueError("private temporary directory changed during setup")
                private_wav_path = private_path / "generated.wav"
                command = [
                    str(python), str(source), "--prompt", prompt,
                    "--dit", MODELS[args.model]["dit"], "--decoder", MODELS[args.model]["decoder"],
                    "--seconds", str(args.duration), "--seed", str(args.seed),
                    "--out", str(private_wav_path),
                ]
                result = runner(command, check=False, env=environment, capture_output=True, text=True)
                if result.returncode != 0:
                    raise RuntimeError(f"Stable Audio MLX failed: {result.stderr.strip() or result.stdout.strip()}")
                actual_duration = probe_wav(private_wav_path, args.duration, runner)
                wav, _ = read_regular_file(private_fd, "generated.wav")
            finally:
                os.close(private_fd)
        if len(wav) < 44 or wav[:4] != b"RIFF" or wav[8:12] != b"WAVE" or int.from_bytes(wav[4:8], "little") + 8 != len(wav):
            raise ValueError("generated output is not a valid RIFF/WAVE file")
        digest = hashlib.sha256(wav).hexdigest()
        metadata = {
            "schema_version": 1,
            "kind": args.kind,
            "prompt": prompt,
            "model": args.model,
            "model_revision": MODEL_REVISION,
            "source_revision": SOURCE_REVISION,
            "seed": args.seed,
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "duration_seconds": actual_duration,
            "licenses": LICENSES,
            "ai_disclosure_required": True,
            "sha256": digest,
        }
        staged_info = write_temp(directory_fd, temporary_wav, wav)
        temporary_wav_created = True
        write_temp(directory_fd, temporary_json, (json.dumps(metadata, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
        temporary_json_created = True
        # Link is atomic and fails if either destination already exists.
        os.link(temporary_wav, filename, src_dir_fd=directory_fd, dst_dir_fd=directory_fd, follow_symlinks=False)
        published_audio = True
        final_info = os.stat(filename, dir_fd=directory_fd, follow_symlinks=False)
        published_audio_identity = (final_info.st_dev, final_info.st_ino)
        if (staged_info.st_dev, staged_info.st_ino) != published_audio_identity:
            raise ValueError("generated WAV changed during publication")
        os.link(temporary_json, metadata_name, src_dir_fd=directory_fd, dst_dir_fd=directory_fd, follow_symlinks=False)
    except BaseException:
        if published_audio and published_audio_identity:
            try:
                published_info = os.stat(filename, dir_fd=directory_fd, follow_symlinks=False)
                if published_audio_identity == (published_info.st_dev, published_info.st_ino):
                    os.unlink(filename, dir_fd=directory_fd)
            except OSError:
                pass
        raise
    finally:
        for temporary, created in ((temporary_wav, temporary_wav_created), (temporary_json, temporary_json_created)):
            if not created:
                continue
            try:
                os.unlink(temporary, dir_fd=directory_fd)
            except FileNotFoundError:
                pass
        os.close(directory_fd)
    return args.output, f"{args.output[:-4]}.json", digest


def main(argv=None):
    args = parse_args(argv)
    try:
        output, sidecar, digest = generate(args, Path.cwd())
        print(f"Generated {output} and {sidecar} (SHA-256 {digest})")
        return 0
    except (OSError, RuntimeError, ValueError) as error:
        print(str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
