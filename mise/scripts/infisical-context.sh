#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

# shellcheck source=mise/scripts/infisical-profile-context.sh
# shellcheck disable=SC1091
source "${ROOT_DIR}/mise/scripts/infisical-profile-context.sh"

if ! infisical_load_profile_context; then
  printf 'Error: Infisicalの現在のProject・環境・パスを読み取れません。mise run infisical loginとProject設定を確認してください。\n' >&2
  exit 1
fi

printf 'Project ID: %s\nEnvironment: %s\nSecret path: %s\n' \
  "$INFISICAL_PROJECT_ID" "$INFISICAL_ENVIRONMENT" "$INFISICAL_SECRET_PATH"
