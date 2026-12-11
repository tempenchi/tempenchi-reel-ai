#!/usr/bin/env bash

#MISE description="elevenlabs 関連のタスクを実行します"
#USAGE arg "[subcommand]" help="実行するサブコマンド" {
#USAGE   choices "login" "credits" "convert-test" "say-test" "connect" "key-register"
#USAGE }
#USAGE flag "--auth <auth>" help="音声テストの認証方式" {
#USAGE   choices "oauth" "api-key"
#USAGE }
#USAGE flag "-v --voice <voice>" help="音声テストで使用するElevenLabs voice ID"

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR" || exit 1

# shellcheck source=mise/common.sh
# shellcheck disable=SC1091
source "${ROOT_DIR}/mise/common.sh"

ELEVENLABS_SUBCOMMANDS=(
  $'login\tElevenLabs APIキーを確認する'
  $'credits\tElevenLabsのクレジット残量を確認する'
  $'convert-test\t音声ファイルを生成する'
  $'say-test\t音声をテスト再生する'
  $'connect\tAPIキーを発行してInfisicalへ登録する'
  $'key-register\t既存のAPIキーを非表示入力して登録する'
)

subcommand_or_fail() {
  local value="$1"
  case "$value" in
  login | credits | convert-test | say-test | connect | key-register)
    printf "%s\n" "$value"
    ;;
  "")
    if [ -t 0 ]; then
      select_one --prompt "サブコマンドを選択 > " -- "${ELEVENLABS_SUBCOMMANDS[@]}"
      return
    fi
    print_red "[Error] サブコマンドを指定してください: login / credits / convert-test / say-test / connect / key-register"$'\n' >&2
    exit 1
    ;;
  *)
    print_red "[Error] Unknown Subcommand '$value'"$'\n' >&2
    exit 1
    ;;
  esac
}

get_target_voice() {
  local input="${usage_voice:-${ELEVENLABS_VOICE_ID:-}}"
  if [ -z "$input" ] && [ -t 0 ]; then
    read -r -p "ElevenLabs voice ID: " input
  fi
  if [[ ! "$input" =~ ^[[:alnum:]_-]+$ ]]; then
    print_red "[Error] voice IDを--voiceまたはELEVENLABS_VOICE_IDで指定してください"$'\n' >&2
    exit 2
  fi
  printf "%s\n" "$input"
}

subcommand="$(subcommand_or_fail "${usage_subcommand:-}")"
auth_mode="${usage_auth:-oauth}"
voice_param="${usage_voice:-}"

if [ -n "${usage_auth:-}" ] && [ "$subcommand" != "convert-test" ] && [ "$subcommand" != "say-test" ]; then
  print_red "[Error] --auth は convert-test または say-test でのみ指定できます"$'\n' >&2
  exit 1
fi

if [ -n "$voice_param" ] && [ "$subcommand" != "convert-test" ] && [ "$subcommand" != "say-test" ]; then
  print_red "[Error] --voice は convert-test または say-test でのみ指定できます"$'\n' >&2
  exit 1
fi

run_voice_test() {
  if [ "$auth_mode" = "api-key" ]; then
    bash "${ROOT_DIR}/mise/scripts/elevenlabs-infisical-run.sh" "$@"
  else
    env -u ELEVENLABS_API_KEY "$@"
  fi
}

case "$subcommand" in
connect)
  exec bash "${ROOT_DIR}/mise/scripts/elevenlabs-connect.sh"
  ;;
key-register)
  exec bash "${ROOT_DIR}/mise/scripts/elevenlabs-key-register.sh"
  ;;
login)
  bash "${ROOT_DIR}/mise/scripts/elevenlabs-infisical-run.sh" \
    pnpm exec -- elevenlabs onboard check
  ;;
credits)
  bash "${ROOT_DIR}/mise/scripts/elevenlabs-infisical-run.sh" \
    pnpm exec -- elevenlabs user subscription get --format json |
    node "${ROOT_DIR}/scripts/elevenlabs-credits.mjs"
  ;;
convert-test)
  voice_id="$(get_target_voice)"
  umask 077
  output_file="$(node --input-type=module -e 'import crypto from "node:crypto"; import fs from "node:fs"; import path from "node:path"; import { dataRoot, ensurePrivateDirectory, resolveStorageRoot } from "./scripts/paths.mjs"; ensurePrivateDirectory(dataRoot); const directory = resolveStorageRoot(path.join(dataRoot, "assets", "audio")); fs.mkdirSync(directory, { recursive: true, mode: 0o700 }); const file = path.join(directory, "elevenlabs-test-" + crypto.randomUUID() + ".mp3"); fs.closeSync(fs.openSync(file, "wx", 0o600)); process.stdout.write(file);')"
  cleanup_output() {
    local exit_status=$?
    trap - EXIT
    if [ "$exit_status" -ne 0 ] && [ -n "${output_file:-}" ]; then
      rm -f -- "$output_file"
    fi
    return "$exit_status"
  }
  trap cleanup_output EXIT
  run_voice_test \
    pnpm exec -- elevenlabs text-to-speech convert \
    --voice-id "$voice_id" \
    --text "[whisper]ナレーションのテストです。" \
    --model-id eleven_v4 \
    --output "$output_file"
  print_green "[ElevenLabs] テスト音声をユーザーデータ領域に保存しました"$'\n'
  trap - EXIT
  ;;
say-test)
  voice_id="$(get_target_voice)"
  run_voice_test \
    pnpm exec -- elevenlabs say \
    --model eleven_v4 \
    --voice "$voice_id" \
    "[whisper]ナレーションのテストです。"
  ;;
*)
  print_red "[Error] Unknown Subcommand '$subcommand'"$'\n' >&2
  exit 1
  ;;
esac
