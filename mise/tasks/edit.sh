#!/usr/bin/env bash

#MISE description="編集画面を起動する"

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

# shellcheck disable=SC1091
source "${ROOT_DIR}/mise/common.sh"

project="$(select_one "$(ls "${ROOT_DIR}/projects")")"
pnpm run build:editor
exec node "${ROOT_DIR}/scripts/voicevox-engine.mjs" edit "$project"
