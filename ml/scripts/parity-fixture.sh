#!/usr/bin/env bash
# Rebuild the committed parity fixtures in packages/core/fixtures from synthetic data (no real data, no network).
#   cd ml && ./scripts/parity-fixture.sh
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=artifacts/parity
CORE=../packages/core/fixtures
mkdir -p "$OUT"
uv run rugml synth --out "$OUT/rows.jsonl"
uv run rugml train --data "$OUT/rows.jsonl" --out "$OUT/fitted.json" --synthetic
uv run rugml losses --data "$OUT/rows.jsonl" --fitted "$OUT/fitted.json" \
  --note "synthetic data: not estimates" --out "$OUT/loss.json"
uv run rugml export --fitted "$OUT/fitted.json" --loss "$OUT/loss.json" \
  --model-id SYNTH-1 --trained-at 2026-12-03T00:00:00Z --out "$CORE/model-synthetic.json"
uv run rugml export --fitted "$OUT/fitted.json" --loss "$OUT/loss.json" \
  --model-id SYNTH-1-B --trained-at 2026-12-03T00:00:00Z --kind logistic --out "$CORE/model-synthetic-logistic.json"
uv run rugml golden --model "$CORE/model-synthetic.json" --data "$OUT/rows.jsonl" --out "$CORE/golden-synthetic.json"
