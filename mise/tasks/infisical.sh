#!/usr/bin/env bash

#MISE description="Infisical関連のタスクを実行します"
#USAGE arg "[subcommand]" help="実行するサブコマンド" {
#USAGE   choices "login" "context"
#USAGE }

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

# shellcheck source=mise/common.sh
# shellcheck disable=SC1091
source "${ROOT_DIR}/mise/common.sh"

INFISICAL_SUBCOMMANDS=(
  $'login\tInfisical CLIへログインします'
  $'context\t現在のInfisical Project・環境・パスを確認します'
)

subcommand_or_fail() {
  local value="$1"
  case "$value" in
  login | context)
    printf '%s\n' "$value"
    ;;
  "")
    if [ -t 0 ]; then
      select_one --prompt "サブコマンドを選択 > " -- "${INFISICAL_SUBCOMMANDS[@]}"
      return
    fi
    print_red "[Error] サブコマンドを指定してください: login / context"$'\n' >&2
    exit 1
    ;;
  *)
    print_red "[Error] Unknown Subcommand '$value'"$'\n' >&2
    exit 1
    ;;
  esac
}

subcommand="$(subcommand_or_fail "${usage_subcommand:-}")"

case "$subcommand" in
login)
  exec bash "${ROOT_DIR}/mise/scripts/infisical-login.sh"
  ;;
context)
  exec bash "${ROOT_DIR}/mise/scripts/infisical-context.sh"
  ;;
*)
  printf 'Error: unknown Infisical subcommand: %s\n' "$subcommand" >&2
  exit 1
  ;;
esac
