#!/usr/bin/env bash

#MISE description="Run project tests and configuration linters"

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

# shellcheck disable=SC1091
source "${ROOT_DIR}/mise/common.sh"

print_section "Check Markdown formatting"
dprint check

print_section "Lint shell scripts"
mapfile -d '' shell_files < <(find mise -type f \( -name '*.sh' -o -name '*.bash' \) -print0)
if ((${#shell_files[@]} > 0)); then
  shellcheck -x -P SCRIPTDIR "${shell_files[@]}"
  shfmt -d "${shell_files[@]}"
fi

print_section "linting toml with tombi"
# 走査範囲を絞るため、git 管理下（未追跡含む・ignore 除く）の toml だけを渡す
toml_files=()
while IFS= read -r f; do toml_files+=("$f"); done < <(git ls-files -co --exclude-standard -- "*.toml")
if [ "${#toml_files[@]}" -gt 0 ]; then
  tombi format --check --diff "${toml_files[@]}"
  tombi lint "${toml_files[@]}"
fi

print_section "Lint YAML"
yamllint .

print_section "Run plan validation tests"
pnpm test
