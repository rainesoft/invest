#!/usr/bin/env bash
# Copy secrets that the database itself needs (cron jobs and triggers) into
# Supabase Vault, so GitHub stays the single place where they are entered.
#
# Usage: sync-vault-secrets.sh <project-ref>
#
# Needs SUPABASE_ACCESS_TOKEN. Writes, in the invest_* namespace only:
#   invest_service_role_key  the project's legacy service_role key, read from
#                            the Supabase Management API (no GitHub secret)
#   invest_cron_secret       from CRON_SECRET, if set
#   invest_webhook_secret    from WEBHOOK_SECRET, if set
# A secret is only written when it is missing or different. Values are masked
# in the log and never printed.
set -euo pipefail

project_ref="${1:?project ref required}"
: "${SUPABASE_ACCESS_TOKEN:?SUPABASE_ACCESS_TOKEN is required}"
api="https://api.supabase.com/v1/projects/${project_ref}"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
chmod 700 "$tmp"
# Keep the token off the command line.
printf 'Authorization: Bearer %s\n' "$SUPABASE_ACCESS_TOKEN" > "$tmp/auth"

# 1. The legacy service_role key.
code=$(curl -sS -o "$tmp/keys" -w '%{http_code}' -H @"$tmp/auth" "$api/api-keys?reveal=true")
if [[ "$code" != "200" ]]; then
  echo "::error::Could not read the project's API keys (HTTP $code)."
  exit 1
fi
service_role_key=$(jq -r '[.[] | select(.name == "service_role")][0].api_key // empty' "$tmp/keys")
rm -f "$tmp/keys"
if [[ -z "$service_role_key" ]]; then
  echo "::error::The project has no legacy service_role key."
  exit 1
fi
echo "::add-mask::$service_role_key"

# 2. Build one idempotent statement per secret.
sql_for() {
  local name="$1" value="$2" tag
  # Dollar-quote the value with a random tag that the value cannot contain.
  tag="v$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
  if [[ "$value" == *"\$${tag}\$"* ]]; then
    echo "::error::Could not quote the value of $name."
    exit 1
  fi
  cat <<SQL
do \$sync\$
declare
  sid uuid;
  val text := \$${tag}\$${value}\$${tag}\$;
begin
  select id into sid from vault.secrets where name = '${name}';
  if sid is null then
    perform vault.create_secret(val, '${name}', 'RaineInvest: synced from GitHub Actions');
  elsif (select decrypted_secret from vault.decrypted_secrets where id = sid) is distinct from val then
    perform vault.update_secret(sid, val);
  end if;
end
\$sync\$;
SQL
}

names=(invest_service_role_key)
{
  sql_for invest_service_role_key "$service_role_key"
  if [[ -n "${CRON_SECRET:-}" ]]; then
    sql_for invest_cron_secret "$CRON_SECRET"
    names+=(invest_cron_secret)
  fi
  if [[ -n "${WEBHOOK_SECRET:-}" ]]; then
    sql_for invest_webhook_secret "$WEBHOOK_SECRET"
    names+=(invest_webhook_secret)
  fi
} > "$tmp/sql"
unset service_role_key

jq -n --rawfile q "$tmp/sql" '{query: $q}' > "$tmp/body"
rm -f "$tmp/sql"

# 3. Run it. The response is not printed: an error could quote the statement.
code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST \
  -H @"$tmp/auth" -H 'Content-Type: application/json' \
  --data-binary @"$tmp/body" "$api/database/query")
if [[ "$code" != "200" && "$code" != "201" ]]; then
  echo "::error::Writing Vault secrets failed (HTTP $code)."
  exit 1
fi
echo "Vault secrets in sync: ${names[*]}"
