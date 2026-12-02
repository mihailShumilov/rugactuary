#!/usr/bin/env bash
# SUPERSEDED on 2 Dec 2026: the pilot now runs on the engine cron (apps/engine/src/pilot/m0-pilot.ts).
# Kept for reference. M0 pilot runner: runs `m0-pilot.ts tick` every 10 minutes until 2026-12-10 12:00Z.
# Capture waves stop at 2026-12-03 14:00Z; after that ticks only take scheduled reserve observations.
# Start (keeps the Mac awake while it runs):
#   nohup caffeinate -i tools/probe/scripts/m0-pilot-runner.sh >/dev/null 2>&1 & echo $! > .probe/m0-pilot.pid
# Stop:  kill "$(cat .probe/m0-pilot.pid)"      Log: .probe/m0-pilot.log
cd "$(dirname "$0")/../../.." || exit 1
mkdir -p .probe
export PROBE_CREDIT_CAP=3500
END=$(date -j -u -f "%Y-%m-%dT%H:%M:%SZ" "2026-12-10T12:00:00Z" +%s)
while [ "$(date +%s)" -lt "$END" ]; do
  pnpm -s probe:run tools/probe/scripts/m0-pilot.ts tick >> .probe/m0-pilot.log 2>&1
  sleep 600
done
