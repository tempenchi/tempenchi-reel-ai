#!/usr/bin/env python3
"""Safely stream one editor upload into assets and publish it without replacement."""

from __future__ import annotations

import argparse
import errno
import json
import os
import re
import secrets
import stat
import sys


EXIT_INVALID = 2
EXIT_NOT_FOUND = 3
EXIT_UNSAFE = 4
EXIT_UNSUPPORTED = 5
EXIT_UNAVAILABLE = 6
EXIT_IO = 7

ALLOWED_EXTENSIONS = {
    ".png", ".jpg", ".jpeg", ".webp", ".svg", ".gif",
    ".mp4", ".mov", ".webm", ".m4v", ".mkv",
    ".wav", ".mp3", ".m4a", ".aac", ".flac", ".ogg",
}


class ImportError(Exception):
    def __init__(self, exit_code: int, message: str):
        super().__init__(message)
        self.exit_code = exit_code


def validate_folder(folder: str) -> list[str]:
    if (
        not isinstance(folder, str)
        or any(character in folder for character in ("\\", "\0", "%", "?", "#"))
        or re.match(r"^[a-zA-Z][a-zA-Z\d+.-]*:", folder)
        or os.path.isabs(folder)
    ):
        raise ImportError(EXIT_INVALID, "invalid destination folder")
    components = folder.split("/")
    if components[0] != "assets" or any(component in {"", ".", ".."} for component in components):
        raise ImportError(EXIT_INVALID, "invalid destination folder")
    return components


def validate_name(name: str) -> str:
    if (
        not isinstance(name, str)
        or name in {"", ".", ".."}
        or any(character in name for character in ("/", "\\", "\0"))
        or any(ord(character) < 32 or ord(character) == 127 for character in name)
        or len(name.encode("utf-8")) > 255
    ):
        raise ImportError(EXIT_INVALID, "invalid file name")
    extension = os.path.splitext(name)[1]
    if extension.lower() not in ALLOWED_EXTENSIONS:
        raise ImportError(EXIT_UNSUPPORTED, "unsupported asset type")
    return extension


def require_secure_support() -> None:
    if (
        os.name != "posix"
        or any(not hasattr(os, flag) for flag in ("O_NOFOLLOW", "O_DIRECTORY"))
        or os.open not in os.supports_dir_fd
        or os.link not in os.supports_dir_fd
        or os.unlink not in os.supports_dir_fd
        or os.link not in os.supports_follow_symlinks
    ):
        raise ImportError(EXIT_UNAVAILABLE, "secure asset import is unavailable")


def open_destination(repo_root: str, folder: str) -> tuple[int, list[int]]:
    components = validate_folder(folder)
    require_secure_support()
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    descriptors: list[int] = []
    try:
        root_fd = os.open(os.path.realpath(repo_root), flags)
        descriptors.append(root_fd)
        current_fd = root_fd
        for component in components:
            try:
                next_fd = os.open(component, flags, dir_fd=current_fd)
            except FileNotFoundError as error:
                raise ImportError(EXIT_NOT_FOUND, "destination folder was not found") from error
            except OSError as error:
                raise ImportError(EXIT_UNSAFE, "destination folder is unsafe") from error
            descriptors.append(next_fd)
            if not stat.S_ISDIR(os.fstat(next_fd).st_mode):
                raise ImportError(EXIT_UNSAFE, "destination component is not a directory")
            current_fd = next_fd
        return current_fd, descriptors
    except ImportError:
        for descriptor in reversed(descriptors):
            os.close(descriptor)
        raise
    except OSError as error:
        for descriptor in reversed(descriptors):
            os.close(descriptor)
        raise ImportError(EXIT_UNSAFE, "destination folder could not be opened safely") from error


def publish(repo_root: str, folder: str, name: str, expected_size: int) -> str:
    extension = validate_name(name)
    if not isinstance(expected_size, int) or expected_size < 0:
        raise ImportError(EXIT_INVALID, "invalid expected file size")

    directory_fd, descriptors = open_destination(repo_root, folder)
    temporary_name = f".video-studio-{secrets.token_hex(16)}.tmp"
    output_fd: int | None = None
    published_name: str | None = None
    try:
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
        try:
            output_fd = os.open(temporary_name, flags, 0o600, dir_fd=directory_fd)
        except OSError as error:
            raise ImportError(EXIT_IO, "temporary asset could not be created") from error
        temp_stat = os.fstat(output_fd)

        received = 0
        while received < expected_size:
            chunk = sys.stdin.buffer.read(min(1024 * 1024, expected_size - received))
            if not chunk:
                raise ImportError(EXIT_INVALID, "upload size did not match the declared size")
            received += len(chunk)
            view = memoryview(chunk)
            while view:
                written = os.write(output_fd, view)
                view = view[written:]
        if sys.stdin.buffer.read(1) != b"\x01" or sys.stdin.buffer.read(1):
            raise ImportError(EXIT_INVALID, "upload was not committed")
        os.fsync(output_fd)
        os.close(output_fd)
        output_fd = None

        stem = name[: -len(extension)] if extension else name
        name_limit = os.fpathconf(directory_fd, "PC_NAME_MAX")
        for suffix in range(1, 1_000_000):
            suffix_text = "" if suffix == 1 else f" ({suffix})"
            if suffix == 1:
                candidate = name
            else:
                stem_limit = name_limit - len((suffix_text + extension).encode("utf-8"))
                if stem_limit < 1:
                    raise ImportError(EXIT_IO, "could not allocate a unique asset name")
                shortened_stem = stem.encode("utf-8")[:stem_limit].decode("utf-8", "ignore")
                candidate = f"{shortened_stem}{suffix_text}{extension}"
            try:
                entry_stat = os.stat(temporary_name, dir_fd=directory_fd, follow_symlinks=False)
                if (
                    not stat.S_ISREG(entry_stat.st_mode)
                    or entry_stat.st_dev != temp_stat.st_dev
                    or entry_stat.st_ino != temp_stat.st_ino
                ):
                    raise ImportError(EXIT_UNSAFE, "temporary asset was replaced")
                os.link(
                    temporary_name,
                    candidate,
                    src_dir_fd=directory_fd,
                    dst_dir_fd=directory_fd,
                    follow_symlinks=False,
                )
                published_stat = os.stat(candidate, dir_fd=directory_fd, follow_symlinks=False)
                if (
                    not stat.S_ISREG(published_stat.st_mode)
                    or published_stat.st_dev != temp_stat.st_dev
                    or published_stat.st_ino != temp_stat.st_ino
                ):
                    raise ImportError(EXIT_UNSAFE, "published asset did not match the upload")
                published_name = candidate
                try:
                    os.fsync(directory_fd)
                except OSError:
                    pass
                break
            except FileExistsError:
                continue
        if published_name is None:
            raise ImportError(EXIT_IO, "could not allocate a unique asset name")
        try:
            os.unlink(temporary_name, dir_fd=directory_fd)
        except OSError:
            # The published hard link is complete; a hidden .tmp is never listed as an asset.
            pass
        return f"{folder}/{published_name}"
    except ImportError:
        raise
    except OSError as error:
        raise ImportError(EXIT_IO, "asset could not be published") from error
    finally:
        if output_fd is not None:
            os.close(output_fd)
        try:
            os.unlink(temporary_name, dir_fd=directory_fd)
        except FileNotFoundError:
            pass
        except OSError:
            pass
        for descriptor in reversed(descriptors):
            os.close(descriptor)


def main() -> int:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--root", required=True)
    parser.add_argument("--folder", required=True)
    parser.add_argument("--name", required=True)
    parser.add_argument("--size", type=int, required=True)
    try:
        args = parser.parse_args()
        asset = publish(args.root, args.folder, args.name, args.size)
        print(json.dumps({"asset": asset}, ensure_ascii=False))
        return 0
    except ImportError as error:
        print(str(error), file=sys.stderr)
        return error.exit_code
    except Exception:
        print("asset import helper failed", file=sys.stderr)
        return EXIT_IO


if __name__ == "__main__":
    raise SystemExit(main())
