#!/usr/bin/env python3
"""Read-only status of the raine-analyst scheduled deployments.

For each deployment in claude-lock.json prints its state (active or paused,
and why), the next run times and the agent version, then the last runs: the
session each one started (with its status and stop reason, and any
session.error events) or the error that stopped the session being created.
Changes nothing. Reads ANTHROPIC_API_KEY; prints IDs, states and error
messages only, never credentials.
"""
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

API = os.environ.get("ANTHROPIC_BASE_URL", "https://api.anthropic.com").rstrip("/")
HEADERS = {
    "x-api-key": os.environ["ANTHROPIC_API_KEY"],
    "anthropic-version": "2026-10-21",
    "anthropic-beta": "managed-agents-2026-04-01",
}
RUNS = int(os.environ.get("STATUS_RUNS", "6"))


def get(path, **params):
    qs = ("?" + urllib.parse.urlencode(params)) if params else ""
    req = urllib.request.Request(f"{API}{path}{qs}", headers=HEADERS)
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return json.loads(res.read() or b"{}")
    except urllib.error.HTTPError as e:
        return {"_error": f"HTTP {e.code} {e.read()[:300]!r}"}


def short(value, n=300):
    text = value if isinstance(value, str) else json.dumps(value)
    return text if len(text) <= n else text[:n] + "..."


lock_path = sys.argv[1] if len(sys.argv) > 1 else "claude-lock.json"
resources = json.load(open(lock_path)).get("resources", {})
deployments = {k: v.get("id") for k, v in resources.items() if k.startswith("./deployments/") and v.get("id")}
if not deployments:
    sys.exit("No deployments in claude-lock.json")

for name, dep_id in deployments.items():
    dep = get(f"/v1/deployments/{dep_id}")
    print(f"\n=== {name} ({dep_id})")
    if "_error" in dep:
        print(f"  could not read: {dep['_error']}")
        continue
    agent = dep.get("agent") or {}
    print(f"  status: {dep.get('status')}  paused_reason: {short(dep.get('paused_reason'))}")
    print(f"  agent: {agent.get('id') if isinstance(agent, dict) else agent} v{agent.get('version') if isinstance(agent, dict) else '?'}")
    print(f"  vault_ids: {dep.get('vault_ids')}")
    print(f"  upcoming: {((dep.get('schedule') or {}).get('upcoming_runs_at') or [])[:3]}")

    runs = get("/v1/deployment_runs", deployment_id=dep_id, limit=RUNS)
    if "_error" in runs:
        print(f"  runs: could not read: {runs['_error']}")
        continue
    for run in runs.get("data", [])[:RUNS]:
        trig = (run.get("trigger_context") or {}).get("type")
        line = f"  - {run.get('created_at')} {trig} agent v{(run.get('agent') or {}).get('version')}"
        if run.get("error"):
            print(f"{line} FAILED {run['error'].get('type')}: {short(run['error'].get('message'))}")
            continue
        sid = run.get("session_id")
        ses = get(f"/v1/sessions/{sid}") if sid else {}
        print(f"{line} session {sid} status={ses.get('status')} stop_reason={short(ses.get('stop_reason'), 120)}")
        events = get(f"/v1/sessions/{sid}/events", limit=200) if sid else {}
        for ev in events.get("data", []):
            if ev.get("type") == "session.error":
                print(f"      session.error: {short(ev.get('error') or ev)}")
