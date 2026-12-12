#!/usr/bin/env bash

#MISE description="Stable Audio MLXを導入・確認します（音楽/SFX共用）"
#USAGE arg "[subcommand]" help="実行するサブコマンド" {
#USAGE   choices "install" "status"
#USAGE }

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

subcommand="${usage_subcommand:-}"
if [[ "$subcommand" != "install" && "$subcommand" != "status" ]]; then
  echo "サブコマンドを指定してください: install / status" >&2
  exit 2
fi

exec python3 "$ROOT_DIR/mise/scripts/stable-audio-mlx.py" "$subcommand"
