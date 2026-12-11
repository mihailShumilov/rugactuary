#!/usr/bin/env bash
# One-off: fill pools.base_name / base_symbol from megafilter responses already in R2 (no CoinGecko calls).
# Usage: ADMIN_TOKEN=... bash scripts/labels-backfill.sh [engine base url]
set -euo pipefail
BASE="${1:-https://rug-actuary-engine.mschumilow.workers.dev}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN}"
cursor=""
total=0
pages=0
while :; do
  if [ -n "$cursor" ]; then body=$(python3 -c 'import json,sys;print(json.dumps({"cursor":sys.argv[1]}))' "$cursor"); else body='{}'; fi
  out=$(curl -sS --fail-with-body -X POST "$BASE/admin/labels/backfill" \
    -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d "$body")
  read -r objects updated cursor < <(python3 -c 'import json,sys;d=json.loads(sys.argv[1]);print(d["objects"],d["updated"],d["cursor"] or "")' "$out")
  pages=$((pages + 1))
  total=$((total + updated))
  echo "page $pages: objects=$objects updated=$updated total=$total"
  [ -z "$cursor" ] && break
done
echo "done: $total pool rows labelled"
