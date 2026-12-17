#!/usr/bin/env python3
import json
import os
import urllib.request

url = 'https://gllwpzoiiqajxqznwago.supabase.co/rest/v1'
key = os.environ.get('SUPABASE_SERVICE_ROLE_KEY')
if not key:
    raise SystemExit('Set SUPABASE_SERVICE_ROLE_KEY in the environment')
headers = {'apikey': key, 'Authorization': f'Bearer {key}', 'Accept-Profile': 'invest'}

def q(ep):
    req = urllib.request.Request(f'{url}/{ep}', headers=headers)
    with urllib.request.urlopen(req) as resp:
        return json.loads(resp.read().decode())

# Fetch last 25 signals to analyze 20 comprehensively
signals = q('trade_opportunities?order=created_at.desc&limit=25')

with open('scratch/signals_analysis_dump.json', 'w') as f:
    json.dump(signals, f, indent=2)

print(f"Dumped {len(signals)} signals to scratch/signals_analysis_dump.json")
