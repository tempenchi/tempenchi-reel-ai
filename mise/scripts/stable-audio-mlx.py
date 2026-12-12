#!/usr/bin/env python3
"""Manage the optional, isolated Stable Audio MLX runtime and model cache."""

import os
import platform
import shutil
import subprocess
import sys
from pathlib import Path

UPSTREAM_COMMIT = "4007b6f2987bcb760626c2b4ae3e3541753984e9"
MODEL_REVISION = "30cb2644da54bfa63275d1bc7f1fa67fc718680f"
MIN_MACOS = (15, 0)
MIN_FREE_BYTES = 10 * 1024**3
DEPENDENCIES = (
    "mlx==0.32.5",
    "mlx-metal==0.32.5",
    "numpy==2.4.6",
    "huggingface-hub==2.7.0",
    "sentencepiece==0.2.3",
    "soundfile==0.14.0",
    "pillow==13.0.0",
)


def runtime_root():
    override = os.environ.get("STABLE_AUDIO_TEST_ROOT")
    if override:
        return Path(override)
    return Path.home() / "Library" / "Application Support" / "Video Studio" / "stable-audio-mlx"


def check_platform():
    if sys.platform != "darwin" or platform.machine() != "arm64":
        raise RuntimeError("Stable Audio MLXにはApple Silicon搭載macOSが必要です（macOS 15以降）。")
    version = tuple(int(part) for part in platform.mac_ver()[0].split(".")[:2])
    if version < MIN_MACOS:
        raise RuntimeError("Stable Audio MLXにはmacOS 15.0以降が必要です。")


def require_install():
    root = runtime_root()
    python = root / ".venv" / "bin" / "python"
    source = root / "source" / "optimized" / "mlx" / "scripts" / "sa3_mlx.py"
    if not python.is_file() or not source.is_file():
        raise RuntimeError("Stable Audio MLXは未導入です。`mise run music install` を実行してください。")
    return root, python, source


def status():
    try:
        root, python, source = require_install()
    except RuntimeError as error:
        print(f"未導入: {error}")
        return 0
    checkout = source.parents[3]
    actual_commit = subprocess.run(["git", "-C", str(checkout), "rev-parse", "HEAD"], check=False, capture_output=True, text=True)
    pinned_fetch = f'revision="{MODEL_REVISION}"'
    if actual_commit.returncode != 0 or actual_commit.stdout.strip() != UPSTREAM_COMMIT:
        print("上流ソース: 不足または版不一致")
        return 1
    if pinned_fetch not in (source.parent / "weights.py").read_text():
        print("モデル取得設定: revision 不一致")
        return 1
    weights = source.parent.parent / "models" / "mlx"
    expected = ("dit_sm-music_f16.npz", "dit_sm-sfx_f16.npz", "same_s_decoder_f32.npz", "same_s_encoder_f32.npz", "t5gemma_f16.npz")
    present = sum((weights / name).exists() for name in expected)
    print(f"Stable Audio MLX: 導入済み ({python})")
    print(f"モデル重み: {present}/{len(expected)} files ({MODEL_REVISION})")
    print(f"Cache: {root}")
    if present != len(expected):
        return 1
    probe = "import importlib.metadata as m; " + "; ".join(
        f"assert m.version('{item.split('==')[0]}') == '{item.split('==')[1]}'"
        for item in DEPENDENCIES
    )
    result = subprocess.run([str(python), "-c", probe], check=False, capture_output=True, text=True)
    print("依存関係: " + ("固定版で導入済み" if result.returncode == 0 else "不足または版不一致"))
    return result.returncode


def install():
    check_platform()
    root = runtime_root()
    root.mkdir(parents=True, exist_ok=True)
    free = shutil.disk_usage(root).free
    if free < MIN_FREE_BYTES:
        raise RuntimeError(f"空き容量が不足しています（必要: 10 GiB以上、現在: {free / 1024**3:.1f} GiB）。")
    print("Stable Audio 3 の Stability AI Community License と、共有 T5Gemma の Gemma Terms を確認してください。")
    print("音楽/SFXの重みを Hugging Face から約2.9 GB取得します。商用利用条件・登録要否を確認してください。")
    print("この確認はライセンスへの同意や登録を行いません。取得を続ける場合だけ DOWNLOAD と入力してください。")
    try:
        answer = input("> ").strip()
    except EOFError:
        answer = ""
    if answer != "DOWNLOAD":
        print("ダウンロードを中止しました。")
        return 1

    checkout = root / "source"
    if not checkout.exists():
        temporary = root / ".source-install"
        shutil.rmtree(temporary, ignore_errors=True)
        subprocess.run(["git", "clone", "--no-checkout", "https://github.com/Stability-AI/stable-audio-3.git", str(temporary)], check=True)
        subprocess.run(["git", "-C", str(temporary), "checkout", "--detach", UPSTREAM_COMMIT], check=True)
        shutil.move(str(temporary), str(checkout))

    source = checkout / "optimized" / "mlx"
    weights_script = source / "scripts" / "weights.py"
    current = weights_script.read_text()
    unpinned = "hf_hub_download(repo_id=REPO_ID, filename=hf_filename)"
    pinned = f'hf_hub_download(repo_id=REPO_ID, filename=hf_filename, revision="{MODEL_REVISION}")'
    if pinned not in current:
        if unpinned not in current:
            raise RuntimeError("上流 weights.py の構造が想定外です。モデル revision を安全に固定できません。")
        weights_script.write_text(current.replace(unpinned, pinned))
    actual_commit = subprocess.check_output(["git", "-C", str(checkout), "rev-parse", "HEAD"], text=True).strip()
    if actual_commit != UPSTREAM_COMMIT:
        raise RuntimeError(f"上流 commit が一致しません: {actual_commit}")

    venv = root / ".venv"
    python = venv / "bin" / "python"
    if not python.is_file():
        candidates = ("python3.11", "python3")
        interpreter = next((shutil.which(name) for name in candidates if shutil.which(name)), None)
        if not interpreter:
            raise RuntimeError("Python 3.11 が必要です。python3.11 を PATH に追加してください。")
        version = subprocess.check_output([interpreter, "-c", "import sys; print('%d.%d' % sys.version_info[:2])"], text=True).strip()
        if version != "3.11":
            raise RuntimeError(f"Python 3.11 が必要です（検出: {version}）。")
        subprocess.run([interpreter, "-m", "venv", str(venv)], check=True)
    env = {**os.environ, "HF_HOME": str(root / "huggingface"), "HF_HUB_DISABLE_TELEMETRY": "1"}
    subprocess.run([str(python), "-m", "pip", "install", *DEPENDENCIES], check=True, env=env)
    env["HF_HUB_CACHE"] = str(root / "huggingface" / "hub")
    try:
        subprocess.run([str(python), str(source / "scripts" / "install.py"), "--download", "sm-music,sm-sfx"], check=True, env=env)
    except subprocess.CalledProcessError as error:
        raise RuntimeError("モデル取得に失敗しました。再度 `mise run music install` を実行すると取得済み cache を再利用します。") from error
    print(f"導入しました。Python 3.11、上流 {UPSTREAM_COMMIT}、モデル {MODEL_REVISION}。")
    return 0


def main(args):
    try:
        if args == ["status"]:
            return status()
        if args == ["install"]:
            return install()
        raise RuntimeError("使い方: mise run music install|status")
    except (OSError, subprocess.CalledProcessError, RuntimeError) as error:
        print(str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
