#!/usr/bin/env bash

#MISE description="Stable Audio MLXを導入・確認します（音楽/SFX共用）"
#USAGE arg "[subcommand]" help="実行するサブコマンド" {
#USAGE   choices "install" "status" "generate"
#USAGE }
#USAGE flag "--kind <kind>" help="生成する音声の種類" {
#USAGE   choices "bgm" "sfx"
#USAGE }
#USAGE flag "--prompt <prompt>" help="生成プロンプト"
#USAGE flag "--duration <seconds>" help="生成尺（秒）"
#USAGE flag "--model <model>" help="Stable Audioモデル" {
#USAGE   choices "medium" "sm-music" "sm-sfx"
#USAGE }
#USAGE flag "--seed <seed>" help="再現用seed"
#USAGE flag "--output <path>" help="assets/music/ または assets/audio/ 配下のWAV相対パス"

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

subcommand="${usage_subcommand:-}"
if [[ "$subcommand" != "install" && "$subcommand" != "status" && "$subcommand" != "generate" ]]; then
  echo "サブコマンドを指定してください: install / status / generate" >&2
  exit 2
fi

if [[ "$subcommand" == "generate" ]]; then
  exec python3 "$ROOT_DIR/mise/scripts/stable-audio-generate.py" \
    --kind "${usage_kind:-}" \
    --prompt "${usage_prompt:-}" \
    --duration "${usage_duration:-}" \
    --model "${usage_model:-}" \
    --seed "${usage_seed:-}" \
    --output "${usage_output:-}"
fi

exec python3 "$ROOT_DIR/mise/scripts/stable-audio-mlx.py" "$subcommand"
