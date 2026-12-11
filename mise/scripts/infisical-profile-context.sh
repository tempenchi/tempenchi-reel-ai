#!/usr/bin/env bash

# Load the current Infisical project, environment, and path without exposing the
# rest of `infisical profile current`, which includes profile and organization data.
infisical_load_profile_context() {
  local profile_output
  local context_values
  local normalized_secret_path
  local INFISICAL_PROFILE_PROJECT_ID
  local INFISICAL_PROFILE_ENVIRONMENT
  local INFISICAL_PROFILE_SECRET_PATH

  command -v infisical >/dev/null 2>&1 || return 1

  if ! profile_output="$(NO_COLOR=1 infisical --silent --log-format plain profile current 2>/dev/null)"; then
    return 1
  fi

  if ! context_values="$(printf '%s\n' "$profile_output" | awk '
    function trim(value) {
      sub(/^[[:space:]]+/, "", value)
      sub(/[[:space:]]+$/, "", value)
      return value
    }
    /^Project:/ {
      project_count++
      if ($0 !~ /^Project:[[:space:]]+[^[:space:]]/) {
        invalid = 1
        next
      }
      project = $0
      sub(/^Project:[[:space:]]*/, "", project)
      project = trim(project)
      next
    }
    /^Environment:/ {
      environment_count++
      if ($0 !~ /^Environment:[[:space:]]+[^[:space:]]/) {
        invalid = 1
        next
      }
      environment = $0
      sub(/^Environment:[[:space:]]*/, "", environment)
      environment = trim(environment)
      next
    }
    /^Secret path:/ {
      path_count++
      if ($0 !~ /^Secret path:[[:space:]]+[^[:space:]]/) {
        invalid = 1
        next
      }
      secret_path = $0
      sub(/^Secret path:[[:space:]]*/, "", secret_path)
      secret_path = trim(secret_path)
    }
    END {
      if (invalid || project_count != 1 || environment_count != 1 || path_count != 1 ||
          project == "" || environment == "" || secret_path == "") {
        exit 1
      }
      printf "%s\n%s\n%s\n", project, environment, secret_path
    }
  ')"; then
    return 1
  fi

  {
    IFS= read -r INFISICAL_PROFILE_PROJECT_ID || return 1
    IFS= read -r INFISICAL_PROFILE_ENVIRONMENT || return 1
    IFS= read -r INFISICAL_PROFILE_SECRET_PATH || return 1
  } <<<"$context_values"

  if [[ ! "$INFISICAL_PROFILE_PROJECT_ID" =~ ^[[:xdigit:]]{8}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{12}$ ]]; then
    return 1
  fi
  [[ "$INFISICAL_PROFILE_ENVIRONMENT" =~ ^[[:alnum:]_-]+$ ]] || return 1
  infisical_validate_secret_path "$INFISICAL_PROFILE_SECRET_PATH" || return 1

  if [[ -z "${INFISICAL_PROJECT_ID+x}" ]]; then
    INFISICAL_PROJECT_ID="$INFISICAL_PROFILE_PROJECT_ID"
  fi
  if [[ -z "${INFISICAL_ENVIRONMENT+x}" ]]; then
    INFISICAL_ENVIRONMENT="$INFISICAL_PROFILE_ENVIRONMENT"
  fi
  if [[ -z "${INFISICAL_SECRET_PATH+x}" ]]; then
    INFISICAL_SECRET_PATH="$INFISICAL_PROFILE_SECRET_PATH"
  fi

  [[ "$INFISICAL_PROJECT_ID" =~ ^[[:xdigit:]]{8}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{12}$ ]] || return 1
  [[ "$INFISICAL_ENVIRONMENT" =~ ^[[:alnum:]_-]+$ ]] || return 1
  infisical_validate_secret_path "$INFISICAL_SECRET_PATH" || return 1
  normalized_secret_path="$(infisical_normalize_secret_path "$INFISICAL_SECRET_PATH")" || return 1
  INFISICAL_SECRET_PATH="$normalized_secret_path"

  return 0
}

infisical_validate_secret_path() {
  local path_component
  local -a path_components
  local secret_path="$1"

  [[ "$secret_path" == /* && "$secret_path" != *//* && "$secret_path" != *$'\r'* && "$secret_path" != *$'\n'* ]] || return 1
  IFS='/' read -r -a path_components <<<"${secret_path#/}"
  for path_component in "${path_components[@]}"; do
    [[ "$path_component" != "." && "$path_component" != ".." ]] || return 1
  done

  return 0
}

infisical_normalize_secret_path() {
  local secret_path="$1"

  while [[ "$secret_path" != "/" && "$secret_path" == */ ]]; do
    secret_path="${secret_path%/}"
  done

  printf '%s\n' "$secret_path"
}
