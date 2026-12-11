#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

command -v infisical >/dev/null 2>&1 || {
  printf 'Error: Infisical CLI is unavailable. Run mise install first.\n' >&2
  exit 127
}

exec infisical login
