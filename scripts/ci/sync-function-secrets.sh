#!/usr/bin/env bash
# Copy edge function secrets from the CI environment into Supabase.
#
# Usage: sync-function-secrets.sh <project-ref> NAME [NAME...]
#
# For each NAME, the value is read from the environment variable of the same
# name. Empty or unset names are skipped, so the value already stored in
# Supabase is kept. Values are never printed.
set -euo pipefail

project_ref="${1:?project ref required}"
shift

# Supabase provides these to every function and refuses to let you set them.
reserved_re='^SUPABASE_'

pairs=()
set_names=()
skipped=()
for name in "$@"; do
  if [[ ! "$name" =~ ^[A-Z][A-Z0-9_]*$ ]]; then
    echo "::error::Invalid secret name: $name"
    exit 1
  fi
  if [[ "$name" =~ $reserved_re ]]; then
    echo "::error::$name is reserved by Supabase and cannot be set"
    exit 1
  fi
  value="${!name-}"
  if [[ -z "$value" ]]; then
    skipped+=("$name")
    continue
  fi
  pairs+=("$name=$value")
  set_names+=("$name")
done

if (( ${#skipped[@]} )); then
  echo "Not set in GitHub (keeping the current Supabase value, if any): ${skipped[*]}"
fi

if (( ${#pairs[@]} == 0 )); then
  echo "No secrets to sync."
  exit 0
fi

echo "Syncing ${#set_names[@]} secrets to Supabase: ${set_names[*]}"
supabase secrets set --project-ref "$project_ref" "${pairs[@]}" >/dev/null
echo "Secrets synced."
