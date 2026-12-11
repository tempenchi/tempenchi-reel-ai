#!/usr/bin/env bash

set -euo pipefail
set +x

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

# shellcheck source=mise/scripts/infisical-profile-context.sh
# shellcheck disable=SC1091
source "${ROOT_DIR}/mise/scripts/infisical-profile-context.sh"

if ! infisical_load_profile_context; then
  printf 'Unable to read the current Infisical project, environment, and path. Run mise run infisical context for details.\n' >&2
  exit 1
fi

if [[ $# -eq 0 ]]; then
  printf 'A command to run with Infisical secrets is required.\n' >&2
  exit 2
fi

if ! secret_value="$(
  infisical secrets-manager secrets get ELEVENLABS_API_KEY \
    --projectId "$INFISICAL_PROJECT_ID" \
    --env "$INFISICAL_ENVIRONMENT" \
    --path "$INFISICAL_SECRET_PATH" \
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
          const secrets = rows.filter((row) => row.secretKey === "ELEVENLABS_API_KEY");
          if (secrets.length !== 1 || typeof secrets[0].secretValue !== "string" ||
              secrets[0].secretValue.length === 0 || secrets[0].secretValue === "*not found*" ||
              /[\r\n]/.test(secrets[0].secretValue)) {
            process.exitCode = 2;
            return;
          }
          process.stdout.write(secrets[0].secretValue);
        } catch {
          process.exitCode = 2;
        }
      });
    '
)"; then
  printf 'Unable to retrieve ELEVENLABS_API_KEY from Infisical for the selected project, environment, and path.\n' >&2
  exit 1
fi

if [[ -z "$secret_value" ]]; then
  printf 'Infisical returned an empty ELEVENLABS_API_KEY for the selected project, environment, and path.\n' >&2
  exit 1
fi

export ELEVENLABS_API_KEY="$secret_value"
unset secret_value
exec "$@"
