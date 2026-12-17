#!/usr/bin/env bash
# Check the RaineInvest Vercel project exists (create it only with
# VERCEL_CREATE_PROJECT=true), copy environment variables into it from the CI
# environment, and attach the domains.
#
# Needs VERCEL_TOKEN and VERCEL_PROJECT_NAME. Optional: VERCEL_SCOPE (team
# slug; leave empty for a personal account), VERCEL_ROOT_DIR, VERCEL_DOMAINS,
# VERCEL_CREATE_PROJECT.
#
# Usage: vercel-setup.sh NAME [NAME...]
# Each NAME is read from the environment variable of the same name. Empty or
# unset names are skipped, so the value already stored in Vercel is kept.
# NEXT_PUBLIC_* values are stored as plain text (they ship to the browser
# anyway); everything else is stored encrypted. Values are never printed.
set -euo pipefail

: "${VERCEL_TOKEN:?VERCEL_TOKEN is required}"
: "${VERCEL_PROJECT_NAME:?VERCEL_PROJECT_NAME is required}"
root_dir="${VERCEL_ROOT_DIR:-apps/raineinvest}"
domains="${VERCEL_DOMAINS:-raineinvest.com www.raineinvest.com}"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
chmod 700 "$tmp"
printf 'Authorization: Bearer %s\n' "$VERCEL_TOKEN" > "$tmp/auth"

# vercel_api METHOD PATH [BODY_FILE]: sets $code, response in $tmp/resp.
vercel_api() {
  local method="$1" path="$2" body="${3-}" url
  url="https://api.vercel.com${path}"
  if [[ -n "${VERCEL_SCOPE:-}" ]]; then
    [[ "$url" == *\?* ]] && url+="&" || url+="?"
    url+="slug=${VERCEL_SCOPE}"
  fi
  local args=(-sS -o "$tmp/resp" -w '%{http_code}' -X "$method" -H @"$tmp/auth")
  if [[ -n "$body" ]]; then
    args+=(-H 'Content-Type: application/json' --data-binary @"$body")
  fi
  code=$(curl "${args[@]}" "$url")
}

api_error() { jq -r '.error.message // .error.code // "unknown error"' "$tmp/resp" 2>/dev/null || echo "unknown error"; }

# 1. Project: create it if missing, then make sure its build settings are right.
vercel_api GET "/v9/projects/${VERCEL_PROJECT_NAME}"
if [[ "$code" == "404" && "${VERCEL_CREATE_PROJECT:-false}" != "true" ]]; then
  echo "::error::Vercel project ${VERCEL_PROJECT_NAME} not found in scope '${VERCEL_SCOPE:-personal account}'. Check VERCEL_PROJECT_NAME and VERCEL_SCOPE, or set the variable VERCEL_CREATE_PROJECT=true to create it."
  exit 1
elif [[ "$code" == "404" ]]; then
  jq -n --arg n "$VERCEL_PROJECT_NAME" --arg r "$root_dir" \
    '{name: $n, framework: "nextjs", rootDirectory: $r}' > "$tmp/body"
  vercel_api POST "/v11/projects" "$tmp/body"
  if [[ "$code" != "200" && "$code" != "201" ]]; then
    echo "::error::Creating Vercel project ${VERCEL_PROJECT_NAME} failed (HTTP $code): $(api_error)"
    exit 1
  fi
  echo "Created Vercel project ${VERCEL_PROJECT_NAME}."
elif [[ "$code" != "200" ]]; then
  echo "::error::Reading Vercel project ${VERCEL_PROJECT_NAME} failed (HTTP $code): $(api_error)"
  exit 1
fi
project_id=$(jq -r '.id' "$tmp/resp")

jq -n --arg r "$root_dir" '{framework: "nextjs", rootDirectory: $r}' > "$tmp/body"
vercel_api PATCH "/v9/projects/${project_id}" "$tmp/body"
if [[ "$code" != "200" ]]; then
  echo "::error::Updating Vercel project settings failed (HTTP $code): $(api_error)"
  exit 1
fi
echo "Project ${VERCEL_PROJECT_NAME}: framework nextjs, root directory ${root_dir}."

# 2. Environment variables, for production and preview deployments.
set_names=()
skipped=()
for name in "$@"; do
  if [[ ! "$name" =~ ^[A-Z][A-Z0-9_]*$ ]]; then
    echo "::error::Invalid variable name: $name"
    exit 1
  fi
  if [[ -z "${!name-}" ]]; then
    skipped+=("$name")
    continue
  fi
  type="encrypted"
  [[ "$name" == NEXT_PUBLIC_* ]] && type="plain"
  # jq reads the value from the environment, so it never appears in argv.
  export "$name"
  jq -n --arg k "$name" --arg t "$type" \
    '{key: $k, value: env[$k], type: $t, target: ["production", "preview"]}' > "$tmp/body"
  vercel_api POST "/v10/projects/${project_id}/env?upsert=true" "$tmp/body"
  rm -f "$tmp/body"
  if [[ "$code" != "200" && "$code" != "201" ]]; then
    echo "::error::Setting $name failed (HTTP $code): $(api_error)"
    exit 1
  fi
  set_names+=("$name")
done
if (( ${#skipped[@]} )); then
  echo "Not set in GitHub (keeping the current Vercel value, if any): ${skipped[*]}"
fi
echo "Set ${#set_names[@]} environment variables: ${set_names[*]-}"

# 3. Domains. Problems here are reported but do not stop the deploy.
for domain in $domains; do
  jq -n --arg d "$domain" '{name: $d}' > "$tmp/body"
  vercel_api POST "/v10/projects/${project_id}/domains" "$tmp/body"
  if [[ "$code" != "200" && "$code" != "201" && "$code" != "409" ]]; then
    echo "::warning::Could not add ${domain} (HTTP $code): $(api_error)"
    continue
  fi
  vercel_api GET "/v9/projects/${project_id}/domains/${domain}"
  if [[ "$code" == "200" ]]; then
    if [[ "$(jq -r '.verified' "$tmp/resp")" == "true" ]]; then
      echo "Domain ${domain}: attached and verified."
    else
      echo "::warning::Domain ${domain} is attached but not verified. Open the project's Domains page in Vercel to see the DNS record it needs."
    fi
  else
    echo "::warning::Domain ${domain} is not attached to ${VERCEL_PROJECT_NAME} (HTTP $code): $(api_error)"
  fi
done

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  echo "project_id=${project_id}" >> "$GITHUB_OUTPUT"
fi
