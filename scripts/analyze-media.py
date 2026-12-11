#!/usr/bin/env python3
"""List local media details for an edit-plan draft."""

import json
import subprocess
import sys
from pathlib import Path

MEDIA_SUFFIXES = {
    ".mp4", ".mov", ".m4v", ".mkv", ".webm", ".avi",
    ".jpg", ".jpeg", ".png", ".webp", ".gif", ".svg",
    ".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg",
}


def inspect(file: Path) -> dict:
    result = subprocess.run(
        [
            "ffprobe", "-v", "error", "-show_format", "-show_streams", "-of", "json", str(file)
        ], check=False, capture_output=True, text=True,
    )
    if result.returncode != 0:
        return {"path": file.as_posix(), "error": result.stderr.strip() or "ffprobe failed"}

    payload = json.loads(result.stdout)
    streams = payload.get("streams", [])
    video = next((stream for stream in streams if stream.get("codec_type") == "video"), None)
    audio = next((stream for stream in streams if stream.get("codec_type") == "audio"), None)
    fmt = payload.get("format", {})
    return {
        "path": file.as_posix(),
        "durationSeconds": float(fmt["duration"]) if fmt.get("duration") else None,
        "format": fmt.get("format_name"),
        "video": None if not video else {
            "codec": video.get("codec_name"), "width": video.get("width"), "height": video.get("height"),
            "fps": video.get("avg_frame_rate") or video.get("r_frame_rate"),
        },
        "audio": None if not audio else {
            "codec": audio.get("codec_name"), "sampleRate": audio.get("sample_rate"), "channels": audio.get("channels"),
        },
    }


def main() -> int:
    root = Path(sys.argv[1] if len(sys.argv) > 1 else "assets").expanduser()
    if not root.exists():
        print(f"素材ディレクトリがありません: {root}", file=sys.stderr)
        return 1
    if root.is_file():
        files = [root]
    else:
        files = sorted(file for file in root.rglob("*") if file.is_file() and file.suffix.lower() in MEDIA_SUFFIXES)
    print(json.dumps([inspect(file) for file in files], ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
