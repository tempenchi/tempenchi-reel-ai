#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

set +x

fail() {
  printf 'Error: %s\n' "$1" >&2
  exit 1
}

[[ -t 0 ]] || fail "A terminal is required for hidden key input. No key was registered."
command -v infisical >/dev/null 2>&1 || fail "Infisical CLI is unavailable. Run mise install first."
command -v node >/dev/null 2>&1 || fail "Node.js is unavailable. Install the tools declared in mise.toml first."

# shellcheck source=mise/scripts/elevenlabs-infisical-store.sh
# shellcheck disable=SC1091
source "${ROOT_DIR}/mise/scripts/elevenlabs-infisical-store.sh"

infisical_load_profile_context || fail "Unable to read the current Infisical project, environment, and path. No key was registered. Run mise run infisical context for details."

printf 'Infisical destination: %s / %s / %s\n' \
  "$INFISICAL_PROJECT_ID" "$INFISICAL_ENVIRONMENT" "$INFISICAL_SECRET_PATH"

infisical_prepare_elevenlabs_key_store || fail "Infisical access or destination could not be verified. No key was registered. Check mise run infisical context and your Infisical permissions."

read -r -p "Confirm you can write secrets to this destination [y/N]: " write_access_confirmed
case "$write_access_confirmed" in
y | Y | yes | YES) ;;
*) fail "Write access was not confirmed. No key was registered." ;;
esac

umask 077
temp_dir="$(mktemp -d "${TMPDIR:-/tmp}/video-studio-elevenlabs.XXXXXX")"
chmod 700 "$temp_dir"

cleanup() {
  local exit_status=$?
  trap - EXIT INT TERM
  if [[ -n "${temp_dir:-}" && -d "$temp_dir" ]]; then
    rm -r -- "$temp_dir" 2>/dev/null || true
  fi
  return "$exit_status"
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

key_file="$temp_dir/elevenlabs.env"
read -r -s -p "Existing ElevenLabs API key (input hidden): " api_key
printf '\n'
[[ -n "$api_key" && "$api_key" != *$'\r'* ]] || fail "The key is empty or invalid. No key was registered."

escaped_api_key="${api_key//\\/\\\\}"
escaped_api_key="${escaped_api_key//\"/\\\"}"
printf 'ELEVENLABS_API_KEY="%s"\n' "$escaped_api_key" >"$key_file"
unset api_key escaped_api_key
chmod 600 "$key_file"

if ! infisical_store_elevenlabs_key_file "$key_file"; then
  fail "Infisical registration failed. The key value was not displayed."
fi

printf 'ELEVENLABS_API_KEY was stored in Infisical (%s, %s:%s).\n' \
  "$INFISICAL_ELEVENLABS_KEY_ACTION" "$INFISICAL_ENVIRONMENT" "$INFISICAL_SECRET_PATH"
