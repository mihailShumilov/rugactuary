"""rugml pull — read the engine's dataset export and write local training files (BUILD_SPEC §7.5, ADR 007).

The engine writes two files to the R2 RAW bucket (nightly cron or `POST /admin/dataset/export`), each with a
`<date>.manifest.json` next to it: `datasets/F1/L1/<date>.jsonl.gz` (resolved forward rows, the protocol P1 §6
training input) and `datasets/F1/L1-PI/<date>.jsonl.gz` (backfill rows, descriptive only). This command never
calls CoinGecko. Sources:

- `--src <file>`: a local copy (`.jsonl` or `.jsonl.gz`), e.g. from
  `pnpm exec wrangler r2 object get rugactuary-raw/datasets/F1/L1/<date>.jsonl.gz --file … --remote`;
- `--r2-key datasets/F1/L1/<date>.jsonl.gz`: download with the S3 API; credentials come from the environment
  (`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, kept in local `.env` only) and are never printed.
  Use an R2 API token scoped to Object Read only on the RAW bucket: pull never writes to R2.

Every row is validated (`rug-actuary-rows/v1`). Outputs in `--out`, written only for the sources the file holds:
`rows-forward.jsonl` (the training input for `rugml train`) and `rows-backfill.jsonl` (descriptive only: strict-L1
status, L1-PI view in provenance, reserve unobserved; `rugml train` refuses it, ADR 007), plus
`pull-manifest.json` (`pull-manifest-backfill.json` for a backfill-only file) with the source, its sha256 and
counts. If a manifest is given (`--manifest` or the `.manifest.json` next to an R2 key), the
uncompressed JSONL sha256 must match it.
"""

import argparse
import gzip
import hashlib
import json
import os
import tempfile
from collections import Counter
from pathlib import Path
from typing import Any

from rugml.dataset import ROWS_FORMAT, SchemaMismatch, rows_to_frame, write_rows

DEFAULT_BUCKET = "rugactuary-raw"


def add_args(p: argparse.ArgumentParser) -> None:
    src = p.add_mutually_exclusive_group(required=True)
    src.add_argument("--src", type=Path, help="local export file (.jsonl or .jsonl.gz)")
    src.add_argument("--r2-key", help="R2 key of the export, e.g. datasets/F1/L1/2026-12-10.jsonl.gz")
    p.add_argument("--bucket", default=DEFAULT_BUCKET, help="R2 bucket (with --r2-key)")
    p.add_argument("--manifest", type=Path, help="export manifest JSON to check the sha256 against")
    p.add_argument("--out", type=Path, default=Path("data"), help="local dataset directory (gitignored)")


def _r2_download(bucket: str, key: str, dest: Path) -> None:
    import boto3  # imported lazily: tests and --src never need it

    account = os.environ.get("R2_ACCOUNT_ID")
    key_id = os.environ.get("R2_ACCESS_KEY_ID")
    secret = os.environ.get("R2_SECRET_ACCESS_KEY")
    if not (account and key_id and secret):
        raise SystemExit("R2_ACCOUNT_ID, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY must be set for --r2-key")
    s3 = boto3.client(
        "s3",
        endpoint_url=f"https://{account}.r2.cloudflarestorage.com",
        aws_access_key_id=key_id,
        aws_secret_access_key=secret,
        region_name="auto",
    )
    s3.download_file(bucket, key, str(dest))


def _read_bytes(path: Path) -> bytes:
    raw = path.read_bytes()
    return gzip.decompress(raw) if raw[:2] == b"\x1f\x8b" else raw


def pull(src: Path, out: Path, manifest: dict[str, Any] | None, origin: str) -> dict[str, Any]:
    text = _read_bytes(src)
    sha = hashlib.sha256(text).hexdigest()
    if manifest is not None:
        if manifest.get("format") != ROWS_FORMAT:
            raise SchemaMismatch(f"manifest format {manifest.get('format')!r} is not {ROWS_FORMAT}")
        if manifest.get("sha256_jsonl") != sha:
            raise SchemaMismatch("export sha256 does not match its manifest")
    rows: list[dict[str, Any]] = []
    for i, line in enumerate(text.decode("utf-8").splitlines(), 1):
        if line.strip():
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError as exc:
                raise SchemaMismatch(f"line {i}: invalid JSON ({exc})") from exc
    rows_to_frame(rows, allow_backfill=True)  # validates every row and id uniqueness
    forward = [r for r in rows if r.get("source", "forward") == "forward"]
    backfill = [r for r in rows if r.get("source") == "backfill"]
    backfill_only = bool(backfill) and not forward
    # Each engine file holds one source: pulling one never overwrites the other's local file.
    if not backfill_only:
        write_rows(forward, out / "rows-forward.jsonl")
    if backfill:
        write_rows(backfill, out / "rows-backfill.jsonl")
    counts: dict[str, Any] = {}
    for name, part in (("forward", forward), ("backfill", backfill)):
        counts[name] = {
            "rows": len(part),
            "pools": len({r["pool"] for r in part}),
            "by_head_status": dict(sorted(Counter(f"{r['h']}|{r['status']}" for r in part).items())),
        }
    result = {
        "format": ROWS_FORMAT,
        "source": origin,
        "sha256_jsonl": sha,
        "manifest_checked": manifest is not None,
        "counts": counts,
        "outputs": {
            **({} if backfill_only else {"forward": "rows-forward.jsonl"}),
            **({"backfill": "rows-backfill.jsonl"} if backfill else {}),
        },
        "note": "train on rows-forward.jsonl (protocol P1 §6); backfill rows are descriptive only (ADR 007)",
    }
    name = "pull-manifest-backfill.json" if backfill_only else "pull-manifest.json"
    (out / name).write_text(json.dumps(result, indent=1) + "\n")
    return result


def run(args: argparse.Namespace) -> int:
    manifest: dict[str, Any] | None = json.loads(args.manifest.read_text()) if args.manifest else None
    if args.src is not None:
        result = pull(args.src, args.out, manifest, str(args.src))
    else:
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "export.jsonl.gz"
            _r2_download(args.bucket, args.r2_key, dest)
            if manifest is None and args.r2_key.endswith(".jsonl.gz"):
                mpath = Path(tmp) / "manifest.json"
                _r2_download(args.bucket, args.r2_key.removesuffix(".jsonl.gz") + ".manifest.json", mpath)
                manifest = json.loads(mpath.read_text())
            result = pull(dest, args.out, manifest, f"r2://{args.bucket}/{args.r2_key}")
    print(json.dumps({"out": str(args.out), "counts": result["counts"], "sha256_jsonl": result["sha256_jsonl"]}))
    return 0
