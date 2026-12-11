#!/usr/bin/env bash

#MISE description="Format Markdown and shell scripts"

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

# shellcheck disable=SC1091
source "${ROOT_DIR}/mise/common.sh"

print_section "Format Markdown"
dprint fmt

print_section "Format shell scripts"
mapfile -d '' shell_files < <(find mise -type f \( -name '*.sh' -o -name '*.bash' \) -print0)
if ((${#shell_files[@]} > 0)); then
  shfmt -w "${shell_files[@]}"
fi

print_section "formatting toml with tombi"
# 走査範囲を絞るため、git 管理下（未追跡含む・ignore 除く）の toml だけを渡す
toml_files=()
while IFS= read -r f; do toml_files+=("$f"); done < <(git ls-files -co --exclude-standard -- "*.toml")
if [ "${#toml_files[@]}" -gt 0 ]; then
  tombi format "${toml_files[@]}"
fi

# yamllint には自動修正機能が無いため、parsable 出力を解析して
# `trailing-spaces` 違反の行だけ sed で行末スペースを除去する。
# line-length / indentation など他の違反は dot-lint 側で検出・手動修正する。
print_blue "formatting YAML files with yamllint + sed"$'\n'
yamllint -f parsable . | while IFS= read -r finding; do
  # 形式: file:line:col: [level] message (rule-name)
  if [[ "$finding" =~ ^([^:]+):([0-9]+):[0-9]+:\ .*\(trailing-spaces\)$ ]]; then
    file="${BASH_REMATCH[1]}"
    line_num="${BASH_REMATCH[2]}"
    # `-i.bak` は BSD/GNU 双方で in-place 編集として動く portable 形式。
    # `-E` (ERE) で正規表現方言差を回避する。
    if sed -i.bak -E "${line_num}s/[[:space:]]+\$//" "${file}"; then
      rm -f "${file}.bak"
      print_green "Fixed trailing spaces: ${file}:${line_num}"$'\n'
    else
      print_red "Failed to fix trailing spaces: ${file}:${line_num}"$'\n'
    fi
  fi
done
