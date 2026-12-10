#!/usr/bin/env python3
import json
import os
import sys
import urllib.request

base_url = os.environ.get('SUPABASE_URL')
key = os.environ.get('SUPABASE_SERVICE_ROLE_KEY')
if not base_url or not key:
    sys.exit('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the environment.')
url = f"{base_url.rstrip('/')}/rest/v1"
headers = {'apikey': key, 'Authorization': f'Bearer {key}'}

def q(ep):
    req = urllib.request.Request(f'{url}/{ep}', headers=headers)
    with urllib.request.urlopen(req) as resp:
        return json.loads(resp.read().decode())

# Fetch last 25 signals to analyze 20 comprehensively
signals = q('trade_opportunities?order=created_at.desc&limit=25')

with open('scratch/signals_analysis_dump.json', 'w') as f:
    json.dump(signals, f, indent=2)

print(f"Dumped {len(signals)} signals to scratch/signals_analysis_dump.json")
