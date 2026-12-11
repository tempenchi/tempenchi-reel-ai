#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# shellcheck source=mise/scripts/infisical-profile-context.sh
# shellcheck disable=SC1091
source "${ROOT_DIR}/mise/scripts/infisical-profile-context.sh"

infisical_prepare_elevenlabs_key_store() {
  local path_segment
  local parent_path="/"
  local secret_action
  local -a path_segments

  infisical_load_profile_context || return 1

  infisical secrets-manager projects get "$INFISICAL_PROJECT_ID" \
    --output json --silent --log-destination stderr >/dev/null || return 1
  infisical secrets-manager environments get "$INFISICAL_ENVIRONMENT" \
    --projectId "$INFISICAL_PROJECT_ID" --output json --silent --log-destination stderr >/dev/null || return 1

  IFS='/' read -r -a path_segments <<<"${INFISICAL_SECRET_PATH#/}"
  for path_segment in "${path_segments[@]}"; do
    [[ -n "$path_segment" ]] || continue
    if ! infisical secrets-manager folders get \
      --env "$INFISICAL_ENVIRONMENT" --path "$parent_path" --projectId "$INFISICAL_PROJECT_ID" \
      --output json --silent --log-destination stderr -- "$path_segment" >/dev/null; then
      return 1
    fi

    if [[ "$parent_path" == "/" ]]; then
      parent_path="/$path_segment"
    else
      parent_path="$parent_path/$path_segment"
    fi
  done

  # Keep secret values inside the pipe and return only the required write operation.
  if ! secret_action="$(
    infisical secrets-manager secrets get ELEVENLABS_API_KEY \
      --env "$INFISICAL_ENVIRONMENT" --path "$INFISICAL_SECRET_PATH" --projectId "$INFISICAL_PROJECT_ID" \
      --include-imports=false --secret-overriding=false --expand=false \
      --output json --silent --log-destination stderr 2>/dev/null |
      node -e '
        let input = "";
        process.stdin.setEncoding("utf8");
        process.stdin.on("data", (chunk) => { input += chunk; });
        process.stdin.on("end", () => {
          try {
            const rows = JSON.parse(input);
            if (!Array.isArray(rows)) {
              process.exitCode = 2;
              return;
            }
            const secret = rows.find((row) => row.secretKey === "ELEVENLABS_API_KEY");
            if (!secret || secret.secretValue === "*not found*") {
              process.stdout.write("create");
              return;
            }
            if (typeof secret.secretValue !== "string") {
              process.exitCode = 2;
              return;
            }
            process.stdout.write("update");
          } catch {
            process.exitCode = 2;
          }
        });
      '
  )"; then
    return 1
  fi

  case "$secret_action" in
  create | update) INFISICAL_ELEVENLABS_KEY_ACTION="$secret_action" ;;
  *) return 1 ;;
  esac
}

infisical_store_elevenlabs_key_file() {
  local key_file="$1"
  local action="${INFISICAL_ELEVENLABS_KEY_ACTION:-}"

  [[ "$action" == "create" || "$action" == "update" ]] || return 1
  [[ -f "$key_file" && ! -L "$key_file" && -s "$key_file" ]] || return 1
  chmod 600 "$key_file"

  infisical secrets-manager secrets "$action" \
    --file "$key_file" --env "$INFISICAL_ENVIRONMENT" --path "$INFISICAL_SECRET_PATH" --projectId "$INFISICAL_PROJECT_ID" \
    --type shared --silent --log-destination stderr >/dev/null 2>/dev/null
}
