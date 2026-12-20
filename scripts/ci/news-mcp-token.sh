#!/usr/bin/env bash
# Print the bearer token that protects the news-mcp edge function (raine-news agent).
#
# Same scheme as analyst-mcp-token.sh, with its own label: uses the NEWS_MCP_TOKEN
# GitHub secret if one is set, otherwise derives a stable token from WEBHOOK_SECRET
# (HMAC-SHA256 with a fixed label). deploy-functions stores it as a Supabase function
# secret and the managed-agents workflow stores it in the raine-news vault, so the
# two always agree. To rotate it, change the label version and re-run both workflows.
#
# Callers must mask the output (::add-mask::) before using it.
set -euo pipefail
if [[ -n "${NEWS_MCP_TOKEN:-}" ]]; then
  printf '%s' "$NEWS_MCP_TOKEN"
elif [[ -n "${WEBHOOK_SECRET:-}" ]]; then
  python3 -c 'import hashlib, hmac, os, sys; sys.stdout.write(hmac.new(os.environ["WEBHOOK_SECRET"].encode(), b"raineinvest-news-mcp-v1", hashlib.sha256).hexdigest())'
else
  echo "Neither NEWS_MCP_TOKEN nor WEBHOOK_SECRET is set" >&2
  exit 1
fi
