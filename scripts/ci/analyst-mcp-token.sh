#!/usr/bin/env bash
# Print the bearer token that protects the analyst-mcp edge function.
#
# Uses the ANALYST_MCP_TOKEN GitHub secret if one is set. Otherwise derives a
# stable token from WEBHOOK_SECRET (HMAC-SHA256 with a fixed label), so the
# deploy-functions workflow (which stores it as a Supabase function secret) and
# the managed-agents workflow (which stores it in the Anthropic vault) always
# agree without anyone creating or pasting a secret. To rotate it, change the
# label version here and re-run both workflows.
#
# Callers must mask the output (::add-mask::) before using it.
set -euo pipefail
if [[ -n "${ANALYST_MCP_TOKEN:-}" ]]; then
  printf '%s' "$ANALYST_MCP_TOKEN"
elif [[ -n "${WEBHOOK_SECRET:-}" ]]; then
  python3 -c 'import hashlib, hmac, os, sys; sys.stdout.write(hmac.new(os.environ["WEBHOOK_SECRET"].encode(), b"raineinvest-analyst-mcp-v1", hashlib.sha256).hexdigest())'
else
  echo "Neither ANALYST_MCP_TOKEN nor WEBHOOK_SECRET is set" >&2
  exit 1
fi
