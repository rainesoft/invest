#!/usr/bin/env python3
"""Store an MCP bearer token in a managed agent's Anthropic vault.

Used for raine-analyst (analyst-mcp) and raine-news (news-mcp). Archives any
active credential for the same MCP server URL (a vault allows one per URL), then
creates a static_bearer credential. Reads ANTHROPIC_API_KEY, VAULT_ID, MCP_URL
and MCP_TOKEN (or ANALYST_MCP_TOKEN, the older name) from the environment, and
optionally CREDENTIAL_NAME. Prints IDs only, never the token.
"""
import json
import os
import sys
import urllib.error
import urllib.request

API = os.environ.get("ANTHROPIC_BASE_URL", "https://api.anthropic.com").rstrip("/")
HEADERS = {
    "x-api-key": os.environ["ANTHROPIC_API_KEY"],
    "anthropic-version": "2026-10-21",
    "anthropic-beta": "managed-agents-2026-04-01",
    "content-type": "application/json",
}
VAULT_ID = os.environ["VAULT_ID"]
MCP_URL = os.environ["MCP_URL"]
TOKEN = os.environ.get("MCP_TOKEN") or os.environ["ANALYST_MCP_TOKEN"]
NAME = os.environ.get("CREDENTIAL_NAME", "analyst-mcp bearer")


def call(method, path, body=None):
    req = urllib.request.Request(
        f"{API}{path}", method=method, headers=HEADERS,
        data=json.dumps(body).encode() if body is not None else None,
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return json.loads(res.read() or b"{}")
    except urllib.error.HTTPError as e:
        # The error body never contains the token: it is only ever sent, not echoed.
        sys.exit(f"{method} {path} failed: HTTP {e.code} {e.read()[:500]!r}")


def norm(url):
    return (url or "").strip().rstrip("/").lower()


existing = call("GET", f"/v1/vaults/{VAULT_ID}/credentials?limit=100").get("data", [])
for cred in existing:
    auth = cred.get("auth") or {}
    if cred.get("archived_at") or norm(auth.get("mcp_server_url")) != norm(MCP_URL):
        continue
    call("POST", f"/v1/vaults/{VAULT_ID}/credentials/{cred['id']}/archive", {})
    print(f"Archived old credential {cred['id']}")

created = call("POST", f"/v1/vaults/{VAULT_ID}/credentials", {
    "display_name": NAME,
    "auth": {"type": "static_bearer", "mcp_server_url": MCP_URL, "token": TOKEN},
})
print(f"Created credential {created.get('id')} for {MCP_URL}")
