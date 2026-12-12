# rugml

Offline training for Rug Actuary (BUILD_SPEC §7.5–7.7, protocol P1 §5–§7). Python 3.12, managed with uv.

```bash
uv sync
uv run pytest && uv run ruff check && uv run mypy
```

## Pipeline

```bash
uv run rugml synth    --out artifacts/rows.jsonl                       # synthetic rows (tests / fixtures only)
uv run rugml train    --data artifacts/rows.jsonl --out artifacts/fitted.json [--cuts cuts.json]
uv run rugml losses   --data artifacts/rows.jsonl --fitted artifacts/fitted.json --out artifacts/loss.json
uv run rugml export   --fitted artifacts/fitted.json --loss artifacts/loss.json --model-id M1 \
                      --trained-at 2026-12-10T00:00:00Z --out artifacts/model.json [--kind logistic]
uv run rugml golden   --model artifacts/model.json --data artifacts/rows.jsonl --out artifacts/golden.json
uv run rugml evaluate --model artifacts/model.json --data artifacts/rows.jsonl --out artifacts/report.json \
                      --model-memo-sig <RA1|model memo tx signature>
uv run rugml baseline-model --source model.json --out baseline.json   # frozen baseline A as a rates model (ADR 012)
uv run rugml nightly  # ADR 012 job (GitHub Actions); needs ENGINE_URL and RETRAIN_TOKEN, refuses before 15 Dec
uv run rugml pull     # stub: download datasets/F1/L1 from R2
```

- **Rows** (`rug-actuary-rows/v1`, JSONL): one line per committed prediction record (one per head) with its
  outcome and committed feature vector. Schema in `src/rugml/dataset.py`.
- **Splits** (P1 §6): `--cuts` is a JSON `{T_a, T_cut, T_end}` fixed before validation is scored; without it,
  `train` proposes cuts from pool-creation quantiles. The cuts are written into model.json.
- **Config**: `config/main-f1.json` (hyper-parameters, ≤ 400 trees, ≤ 31 leaves) and `config/monotone-f1.json`
  (monotone constraints with rationale, copied into the model card). Both are drafts until frozen.
- **Evaluate** scores the validation fold once per model hash, only for a hash already committed on-chain; the
  committed ledger `docs/decisions/data/validation-ledger.json` refuses a rerun. Decisions: ADR 004.
- **Parity fixture**: `./scripts/parity-fixture.sh` rebuilds `packages/core/fixtures/{model-synthetic,
  model-synthetic-logistic,golden-synthetic}.json` from synthetic data. Deterministic.
- **JCS**: `src/rugml/jcs.py` is checked against core on `packages/core/fixtures/jcs-vectors.json`
  (regenerate with `pnpm exec tsx packages/core/scripts/gen-jcs-vectors.ts`).

R2 credentials for `pull` live in `ml/.env` (gitignored), never in code.
