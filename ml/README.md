# rugml

Offline training for Rug Actuary (BUILD_SPEC §7.5–7.7). Python 3.12, managed with uv.

```bash
uv sync
uv run rugml {pull,train,evaluate,export,golden}
uv run pytest && uv run ruff check && uv run mypy
```

R2 credentials for `pull` live in `ml/.env` (gitignored), never in code.
