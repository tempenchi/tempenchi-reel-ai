#!/usr/bin/env bash

#MISE description="VOICEVOX Engineを導入・起動します"
#MISE tools = { "aqua:ip7z/7zip" = "26.03" }
#USAGE arg "[subcommand]" help="実行するサブコマンド" {
#USAGE   choices "install" "start" "status"
#USAGE }

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

# shellcheck source=mise/common.sh
# shellcheck disable=SC1091
source "${ROOT_DIR}/mise/common.sh"

VOICEVOX_SUBCOMMANDS=(
  $'install\tOSに合ったEngineを導入する（約2GB）'
  $'start\tEngineをフォアグラウンド起動する'
  $'status\tEngineの起動状態を確認する'
)

subcommand="${usage_subcommand:-}"
if [ -z "$subcommand" ] && [ -t 0 ]; then
  subcommand="$(select_one --prompt "VOICEVOXの操作を選択 > " -- "${VOICEVOX_SUBCOMMANDS[@]}")"
fi
case "$subcommand" in
install | start | status)
  ;;
*)
  echo "サブコマンドを指定してください: install / start / status" >&2
  exit 1
  ;;
esac

exec node "${ROOT_DIR}/scripts/voicevox-engine.mjs" "$subcommand"
