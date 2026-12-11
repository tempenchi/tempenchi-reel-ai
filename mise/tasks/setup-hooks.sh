#!/usr/bin/env bash

#MISE description="Install the repository secret-scanning hooks"

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"
MISE_BIN="$(command -v mise || true)"
if [[ -z "$MISE_BIN" ]]; then
  printf 'mise is not on PATH. Add mise to PATH, then rerun mise run setup-hooks.\n' >&2
  exit 1
fi

if git config --get core.hooksPath >/dev/null; then
  printf 'core.hooksPath is configured; refusing to bypass existing hooks.\n' >&2
  exit 1
fi

HOOKS_DIR="$(git rev-parse --git-path hooks)"
if [[ "$HOOKS_DIR" != /* ]]; then
  HOOKS_DIR="${ROOT_DIR}/${HOOKS_DIR}"
fi
mkdir -p "$HOOKS_DIR"
HOOKS_DIR="$(cd "$HOOKS_DIR" && pwd)"
mise install aqua:awslabs/git-secrets
GIT_SECRETS_PATH="$(mise which git-secrets)"
GIT_SECRETS_BIN_DIR="$(dirname "$GIT_SECRETS_PATH")"
mise install aqua:betterleaks/betterleaks
BETTERLEAKS_VERSION_OUTPUT="$(MISE_AUTO_INSTALL=0 "$MISE_BIN" exec --silent aqua:betterleaks/betterleaks -- betterleaks --version)" || {
  printf 'Unable to run the Betterleaks version selected by mise.toml. Check the installation and network access, then rerun mise run setup-hooks.\n' >&2
  exit 1
}
if [[ ! "$BETTERLEAKS_VERSION_OUTPUT" =~ (^|[^0-9])([0-9]+)\. ]]; then
  printf 'Unable to determine the Betterleaks version: %s\n' "$BETTERLEAKS_VERSION_OUTPUT" >&2
  exit 1
fi
if (( BASH_REMATCH[2] < 2 )); then
  printf 'Betterleaks 2.x or newer is required for --git-diff; mise selected: %s\n' "$BETTERLEAKS_VERSION_OUTPUT" >&2
  exit 1
fi

source_helper="${ROOT_DIR}/.githooks/git-secrets-hook"
target_helper="${HOOKS_DIR}/git-secrets-hook"
legacy_pre_commit_hook() {
  cat <<'EOF'
#!/usr/bin/env bash

set -euo pipefail

HOOKS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec "${HOOKS_DIR}/git-secrets-hook" pre_commit "$@"
EOF
}

if [[ -e "$target_helper" ]] && ! cmp -s "$target_helper" "$source_helper"; then
  printf 'Refusing to overwrite existing hook helper: %s\n' "$target_helper" >&2
  exit 1
fi

for hook_name in pre-commit commit-msg prepare-commit-msg; do
  source_hook="${ROOT_DIR}/.githooks/${hook_name}"
  target_hook="${HOOKS_DIR}/${hook_name}"
  git_secrets_option="${hook_name//-/_}"

  if [[ -e "$target_hook" ]] && ! cmp -s "$target_hook" "$source_hook" && ! cmp -s "$target_hook" <(printf "#!/usr/bin/env bash\ngit secrets --%s_hook -- \"\$@\"\n" "$git_secrets_option") && ! cmp -s "$target_hook" <(printf "#!/usr/bin/env bash\n\nset -euo pipefail\n\nROOT_DIR=\"\$(git rev-parse --show-toplevel)\"\nexec \"\${ROOT_DIR}/.githooks/git-secrets-hook\" %s \"\$@\"\n" "$git_secrets_option") && { [[ "$hook_name" != "pre-commit" ]] || ! cmp -s "$target_hook" <(legacy_pre_commit_hook); }; then
    printf 'Refusing to overwrite existing hook: %s\n' "$target_hook" >&2
    exit 1
  fi
done

"$GIT_SECRETS_PATH" --register-aws

install -m 755 "$source_helper" "$target_helper"
for hook_name in pre-commit commit-msg prepare-commit-msg; do
  install -m 755 "${ROOT_DIR}/.githooks/${hook_name}" "${HOOKS_DIR}/${hook_name}"
done

git config --local video-studio.gitSecretsBinDir "$GIT_SECRETS_BIN_DIR"
git config --local video-studio.miseBinPath "$MISE_BIN"
printf 'Installed secret-scanning hooks in %s.\n' "$HOOKS_DIR"
