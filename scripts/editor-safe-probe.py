#!/usr/bin/env python3
"""Safely open one assets/ file and optionally probe it through its pinned fd."""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import signal
import stat
import subprocess
import sys
import threading
from typing import BinaryIO


EXIT_OK = 0
EXIT_INVALID = 2
EXIT_NOT_FOUND = 3
EXIT_UNSAFE = 4
EXIT_CHANGED = 5
EXIT_UNAVAILABLE = 6
EXIT_PROBE_FAILED = 7
EXIT_INTERNAL = 8

VIDEO_EXTENSIONS = {".mp4", ".mov", ".webm", ".m4v", ".mkv"}
IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".svg", ".gif"}
AUDIO_EXTENSIONS = {".wav", ".mp3", ".m4a", ".aac", ".flac", ".ogg"}


class SafeProbeError(Exception):
    def __init__(self, exit_code: int, message: str):
        super().__init__(message)
        self.exit_code = exit_code


_active_child: subprocess.Popen[bytes] | None = None


def _proxy_diagnostic(stderr: bytes) -> str:
    text = stderr.decode("utf-8", errors="replace")
    diagnostics = (
        (r"no decoder found for:", "ffmpeg: no decoder is available for an audio stream"),
        (r"matches no streams", "ffmpeg: no usable stream matched the proxy mapping"),
        (r"Invalid data found when processing input", "ffmpeg: input media data is invalid"),
        (r"Error while decoding stream", "ffmpeg: media stream decoding failed"),
        (r"Error initializing output stream", "ffmpeg: output encoder initialization failed"),
        (r"Conversion failed", "ffmpeg: media conversion failed"),
    )
    for pattern, message in diagnostics:
        if re.search(pattern, text, re.IGNORECASE):
            return message
    return "ffmpeg: conversion failed; inspect the media and supported codecs"


def _terminate_active_child(signum: int, _frame: object) -> None:
    if _active_child is not None and _active_child.poll() is None:
        _active_child.terminate()
        try:
            _active_child.wait(timeout=1)
        except subprocess.TimeoutExpired:
            _active_child.kill()
            _active_child.wait()
    raise SystemExit(128 + signum)


signal.signal(signal.SIGTERM, _terminate_active_child)
signal.signal(signal.SIGINT, _terminate_active_child)


def _validate_asset(asset: str) -> list[str]:
    if (
        not isinstance(asset, str)
        or any(character in asset for character in ("\\", "\0", "%", "?", "#"))
        or re.match(r"^[a-zA-Z][a-zA-Z\d+.-]*:", asset)
    ):
        raise SafeProbeError(EXIT_INVALID, "invalid asset path")
    components = asset.split("/")
    if (
        len(components) < 2
        or components[0] != "assets"
        or any(component in {"", ".", ".."} for component in components)
        or os.path.isabs(asset)
    ):
        raise SafeProbeError(EXIT_INVALID, "invalid asset path")
    extension = os.path.splitext(components[-1])[1].lower()
    if extension not in VIDEO_EXTENSIONS | IMAGE_EXTENSIONS | AUDIO_EXTENSIONS:
        raise SafeProbeError(EXIT_INVALID, "unsupported asset type")
    return components


def _require_secure_open_support() -> None:
    required_flags = ("O_NOFOLLOW", "O_DIRECTORY")
    if os.name != "posix" or any(not hasattr(os, name) for name in required_flags):
        raise SafeProbeError(EXIT_UNAVAILABLE, "secure asset opening is unavailable")
    if os.open not in os.supports_dir_fd:
        raise SafeProbeError(EXIT_UNAVAILABLE, "secure asset opening is unavailable")


def open_asset_fd(repo_root: str, asset: str) -> tuple[int, os.stat_result]:
    """Open an allowlisted assets/ path without following any symlink component."""
    components = _validate_asset(asset)
    _require_secure_open_support()

    directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    file_flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_NONBLOCK", 0)
    root_path = os.path.realpath(repo_root)
    open_directories: list[int] = []
    file_fd: int | None = None
    try:
        root_fd = os.open(root_path, directory_flags)
        open_directories.append(root_fd)
        if not stat.S_ISDIR(os.fstat(root_fd).st_mode):
            raise SafeProbeError(EXIT_UNSAFE, "repository root is not a directory")

        current_fd = root_fd
        for component in components[:-1]:
            try:
                next_fd = os.open(component, directory_flags, dir_fd=current_fd)
            except FileNotFoundError as error:
                raise SafeProbeError(EXIT_NOT_FOUND, "asset path was not found") from error
            except OSError as error:
                raise SafeProbeError(EXIT_UNSAFE, "asset path is unsafe") from error
            open_directories.append(next_fd)
            if not stat.S_ISDIR(os.fstat(next_fd).st_mode):
                raise SafeProbeError(EXIT_UNSAFE, "asset path is not a directory")
            current_fd = next_fd

        try:
            file_fd = os.open(components[-1], file_flags, dir_fd=current_fd)
        except FileNotFoundError as error:
            raise SafeProbeError(EXIT_NOT_FOUND, "asset file was not found") from error
        except OSError as error:
            raise SafeProbeError(EXIT_UNSAFE, "asset file is unsafe") from error
        file_stat = os.fstat(file_fd)
        if not stat.S_ISREG(file_stat.st_mode):
            raise SafeProbeError(EXIT_UNSAFE, "asset is not a regular file")
        return file_fd, file_stat
    except SafeProbeError:
        if file_fd is not None:
            os.close(file_fd)
        raise
    except FileNotFoundError as error:
        raise SafeProbeError(EXIT_NOT_FOUND, "asset directory was not found") from error
    except OSError as error:
        raise SafeProbeError(EXIT_UNSAFE, "asset could not be opened safely") from error
    finally:
        for descriptor in reversed(open_directories):
            os.close(descriptor)


def _stat_fingerprint(file_stat: os.stat_result) -> dict[str, str]:
    return {
        "device": str(file_stat.st_dev),
        "inode": str(file_stat.st_ino),
        "size": str(file_stat.st_size),
        "mtimeNs": str(file_stat.st_mtime_ns),
        "ctimeNs": str(file_stat.st_ctime_ns),
    }


def _fingerprints_match(left: os.stat_result, right: os.stat_result) -> bool:
    return stat.S_ISREG(left.st_mode) and stat.S_ISREG(right.st_mode) and _stat_fingerprint(
        left
    ) == _stat_fingerprint(right)


def _expected_fingerprint(value: str) -> dict[str, str]:
    try:
        parsed = json.loads(value)
    except json.JSONDecodeError as error:
        raise SafeProbeError(EXIT_INVALID, "invalid expected file fingerprint") from error
    keys = {"device", "inode", "size", "mtimeNs", "ctimeNs"}
    if not isinstance(parsed, dict) or set(parsed) != keys:
        raise SafeProbeError(EXIT_INVALID, "invalid expected file fingerprint")
    if any(not isinstance(parsed[key], str) for key in keys):
        raise SafeProbeError(EXIT_INVALID, "invalid expected file fingerprint")
    try:
        for key in keys:
            int(parsed[key])
    except ValueError as error:
        raise SafeProbeError(EXIT_INVALID, "invalid expected file fingerprint") from error
    return parsed


def run_ffprobe(file_fd: int, stdout: BinaryIO | None = None) -> None:
    output = stdout if stdout is not None else sys.stdout.buffer
    command = [
        "ffprobe",
        "-v",
        "error",
        "-protocol_whitelist",
        "fd",
        "-show_entries",
        "format=duration:stream=codec_type,width,height,duration",
        "-of",
        "json",
        "-fd",
        str(file_fd),
        "fd:",
    ]
    try:
        process = subprocess.Popen(
            command,
            pass_fds=(file_fd,),
            stdout=output,
            stderr=subprocess.DEVNULL,
            close_fds=True,
        )
    except FileNotFoundError as error:
        raise SafeProbeError(EXIT_UNAVAILABLE, "ffprobe is unavailable") from error
    except OSError as error:
        raise SafeProbeError(EXIT_UNAVAILABLE, "ffprobe could not be started") from error
    if process.wait() != 0:
        raise SafeProbeError(EXIT_PROBE_FAILED, "ffprobe could not read the asset")


def run_video_proxy(file_fd: int, stdout: BinaryIO | None = None) -> None:
    global _active_child
    output = stdout if stdout is not None else sys.stdout.buffer
    command = [
        "ffmpeg",
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "fd",
        "-fd",
        str(file_fd),
        "-i",
        "fd:",
        "-fps_mode",
        "passthrough",
        "-map",
        "0:v:0",
        "-map",
        "0:a:u:?",
        "-vf",
        "scale=w='min(1280,iw)':h='min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "26",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-movflags",
        "frag_keyframe+empty_moov+default_base_moof",
        "-f",
        "mp4",
        "pipe:1",
    ]
    try:
        process = subprocess.Popen(
            command,
            pass_fds=(file_fd,),
            stdout=output,
            stderr=subprocess.PIPE,
            close_fds=True,
        )
    except FileNotFoundError as error:
        raise SafeProbeError(EXIT_UNAVAILABLE, "ffmpeg is unavailable") from error
    except OSError as error:
        raise SafeProbeError(EXIT_UNAVAILABLE, "ffmpeg could not be started") from error
    _active_child = process
    stderr = bytearray()

    def drain_stderr() -> None:
        assert process.stderr is not None
        while chunk := process.stderr.read(4096):
            stderr.extend(chunk)
            if len(stderr) > 8192:
                del stderr[:-8192]

    stderr_reader = threading.Thread(target=drain_stderr, daemon=True)
    stderr_reader.start()
    try:
        code = process.wait()
        stderr_reader.join()
        process.stderr.close()
        if code != 0:
            diagnostic = _proxy_diagnostic(bytes(stderr))
            raise SafeProbeError(
                EXIT_PROBE_FAILED,
                f"ffmpeg could not generate a video proxy; {diagnostic}",
            )
    finally:
        _active_child = None


def run_thumbnail(file_fd: int, frame: float, output_file: str) -> None:
    global _active_child
    command = [
        "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error",
        "-protocol_whitelist", "fd", "-fd", str(file_fd), "-ss", str(frame),
        "-i", "fd:", "-frames:v", "1", "-vf", "scale=120:-2",
        "-y", output_file,
    ]
    try:
        process = subprocess.Popen(command, pass_fds=(file_fd,), stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL, close_fds=True)
    except FileNotFoundError as error:
        raise SafeProbeError(EXIT_UNAVAILABLE, "ffmpeg is unavailable") from error
    except OSError as error:
        raise SafeProbeError(EXIT_UNAVAILABLE, "ffmpeg could not be started") from error
    _active_child = process
    try:
        if process.wait(timeout=15) != 0:
            raise SafeProbeError(EXIT_PROBE_FAILED, "ffmpeg could not generate a thumbnail")
    except subprocess.TimeoutExpired as error:
        process.kill()
        process.wait()
        raise SafeProbeError(EXIT_PROBE_FAILED, "thumbnail generation timed out") from error
    finally:
        _active_child = None


def run_asset_operation(
    repo_root: str,
    asset: str,
    mode: str,
    expected: dict[str, str],
    stdout: BinaryIO | None = None,
    frame: float = 0,
    output_file: str | None = None,
) -> None:
    if mode not in {"probe", "verify", "proxy", "thumbnail"}:
        raise SafeProbeError(EXIT_INVALID, "invalid operation mode")

    file_fd, initial_stat = open_asset_fd(repo_root, asset)
    try:
        if _stat_fingerprint(initial_stat) != expected:
            raise SafeProbeError(EXIT_CHANGED, "asset changed after metadata resolution")
        if mode == "probe":
            run_ffprobe(file_fd, stdout)
        elif mode == "proxy":
            run_video_proxy(file_fd, stdout)
        elif mode == "thumbnail":
            if output_file is None or not math.isfinite(frame) or frame < 0:
                raise SafeProbeError(EXIT_INVALID, "invalid thumbnail request")
            run_thumbnail(file_fd, frame, output_file)
        final_stat = os.fstat(file_fd)
        if not _fingerprints_match(initial_stat, final_stat):
            raise SafeProbeError(EXIT_CHANGED, "asset changed while it was being checked")
    finally:
        os.close(file_fd)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--mode", choices=("probe", "verify", "proxy", "thumbnail"), required=True)
    parser.add_argument("--root", required=True)
    parser.add_argument("--asset", required=True)
    parser.add_argument("--expected", required=True)
    parser.add_argument("--frame", type=float, default=0)
    parser.add_argument("--output")
    try:
        args = parser.parse_args(argv)
        expected = _expected_fingerprint(args.expected)
        run_asset_operation(args.root, args.asset, args.mode, expected, frame=args.frame, output_file=args.output)
        return EXIT_OK
    except SafeProbeError as error:
        print(str(error), file=sys.stderr)
        return error.exit_code
    except Exception:
        print("asset metadata helper failed", file=sys.stderr)
        return EXIT_INTERNAL


if __name__ == "__main__":
    raise SystemExit(main())
