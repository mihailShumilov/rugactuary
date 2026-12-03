"""Training rows (`rug-actuary-rows/v1`, JSONL; one line per committed prediction record and head).

A row is one prediction record (protocol P1 §2, one per head) joined with its outcome (§3) and its committed
feature vector (§4, `features_sha256`). Fields:

- prediction_id: str, unique; ECE tie-break key (§7)
- pool: str; pool_created_at: int (unix s) — fold assignment (§6)
- dex: "pumpswap" | "meteora-damm-v2"; quote: str; offset_h: 1 | 6 | 24 | 72
- t0, s, e: int (unix s); h: 24 | 72 | 168 (hours); e = floor_to_hour(s + h·3600) (§3)
- status: "dead" | "alive" | "unresolvable"; death_reason: str | null
- loss_frac: number in [0, 1] | null — outcome `loss_frac` = clip(1 − end_price_ratio, 0, 1) (§3); null when there
  is no end price (e.g. delisted). Used only for LGD / survivor-loss estimation (losses.py), never as a feature.
- model: str — model hash the record was committed under (null for non-committed rows, e.g. synthetic)
- p_death, p_a, p_b: committed probabilities or null (track-record scoring only; never training inputs)
- features: {F1 name: number | null}, exactly the 39 F1 names; null = NaN (§4)

Unresolvable rows are loaded (they count in §8 reports) but never enter training or point metrics.

Optional fields (engine dataset export, ADR 007):

- source: "forward" (default when absent) | "backfill"
- provenance: object. Backfill rows must carry `label_variant = "L1-PI"` (price / inactivity only, reserve
  unobserved) and `reserve_observed = false`; they have s = t0, no model and no probabilities.

Protocol P1 §6 trains on resolved forward records only, so `load_rows` refuses backfill rows unless
`allow_backfill=True`, which only `rugml pull` uses to validate the descriptive file (ADR 007: backfill rows are
never training data; `rugml export` and the engine refuse a card with backfill_rows > 0).
"""

import gzip
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import numpy.typing as npt
import polars as pl

ROWS_FORMAT = "rug-actuary-rows/v1"

# Order is part of F1 (packages/core/src/features.ts F1_FEATURES); a test checks they are identical.
F1_FEATURES: tuple[str, ...] = (
    "age_h",
    "offset_bucket_1",
    "offset_bucket_6",
    "offset_bucket_24",
    "offset_bucket_72",
    "dex_pumpswap",
    "dex_damm_v2",
    "quote_sol",
    "quote_usdc",
    "quote_stock",
    "gt_category_pumpfun",
    "launchpad_details_present",
    "hour_utc_sin",
    "hour_utc_cos",
    "is_weekend",
    "reserve_t0_log",
    "reserve_growth",
    "lp_removed_usd_frac",
    "lp_events_n",
    "vol_first_1h_log",
    "vol_last_1h_log",
    "vol_last_6h_log",
    "trades_last_1h",
    "trades_last_6h",
    "buy_sell_ratio_6h",
    "net_flow_6h_frac",
    "anomalous_frac",
    "uniq_traders_first_1h",
    "uniq_traders_6h",
    "top5_buyer_share",
    "new_buyer_rate_6h",
    "dev_sold_frac",
    "dev_sell_usd_log",
    "dev_sells_n",
    "dev_first_sell_h",
    "ret_since_open",
    "max_drawdown",
    "vol_realized_1h",
    "minutes_since_last_trade",
)
HEADS_H: tuple[int, ...] = (24, 72, 168)
OFFSETS_H: tuple[int, ...] = (1, 6, 24, 72)
DEXES: tuple[str, ...] = ("pumpswap", "meteora-damm-v2")
STATUSES: tuple[str, ...] = ("dead", "alive", "unresolvable")
SOURCES: tuple[str, ...] = ("forward", "backfill")
OPTIONAL_KEYS: frozenset[str] = frozenset({"source", "provenance"})
HOUR = 3600

META_COLUMNS: dict[str, Any] = {
    "prediction_id": pl.String,
    "pool": pl.String,
    "pool_created_at": pl.Int64,
    "dex": pl.String,
    "quote": pl.String,
    "offset_h": pl.Int64,
    "t0": pl.Int64,
    "h": pl.Int64,
    "s": pl.Int64,
    "e": pl.Int64,
    "status": pl.String,
    "death_reason": pl.String,
    "model": pl.String,
    "p_death": pl.Float64,
    "p_a": pl.Float64,
    "p_b": pl.Float64,
    "loss_frac": pl.Float64,
}


class SchemaMismatch(ValueError):
    pass


def window_end(s: int, h: int) -> int:
    """e = floor_to_hour(s + H) (protocol §3)."""
    return (s + h * HOUR) // HOUR * HOUR


def _check_row(r: Any, line: int) -> dict[str, Any]:
    where = f"line {line}"
    if not isinstance(r, dict):
        raise SchemaMismatch(f"{where}: not an object")
    missing = (set(META_COLUMNS) | {"features"}) - set(r)
    extra = set(r) - set(META_COLUMNS) - {"features"} - OPTIONAL_KEYS
    if missing or extra:
        raise SchemaMismatch(f"{where}: missing {sorted(missing)} extra {sorted(extra)}")
    for k in ("prediction_id", "pool", "dex", "quote", "status"):
        if not isinstance(r[k], str) or not r[k]:
            raise SchemaMismatch(f"{where}: {k} must be a non-empty string")
    for k in ("pool_created_at", "offset_h", "t0", "h", "s", "e"):
        if not isinstance(r[k], int) or isinstance(r[k], bool):
            raise SchemaMismatch(f"{where}: {k} must be an integer")
    for k in ("p_death", "p_a", "p_b", "loss_frac"):
        v = r[k]
        if v is not None and not (isinstance(v, int | float) and not isinstance(v, bool) and 0 <= v <= 1):
            raise SchemaMismatch(f"{where}: {k} must be a probability or null")
    for k in ("death_reason", "model"):
        if r[k] is not None and not isinstance(r[k], str):
            raise SchemaMismatch(f"{where}: {k} must be a string or null")
    if r["dex"] not in DEXES:
        raise SchemaMismatch(f"{where}: dex {r['dex']!r} out of scope")
    if r["offset_h"] not in OFFSETS_H or r["h"] not in HEADS_H or r["status"] not in STATUSES:
        raise SchemaMismatch(f"{where}: offset_h / h / status out of range")
    if r["e"] != window_end(r["s"], r["h"]):
        raise SchemaMismatch(f"{where}: e != floor_to_hour(s + h)")
    if not r["pool_created_at"] <= r["t0"] <= r["s"]:
        raise SchemaMismatch(f"{where}: need pool_created_at <= t0 <= s")
    source = r.get("source", "forward")
    if source not in SOURCES:
        raise SchemaMismatch(f"{where}: source must be one of {SOURCES}")
    prov = r.get("provenance")
    if prov is not None and not isinstance(prov, dict):
        raise SchemaMismatch(f"{where}: provenance must be an object")
    if source == "backfill":
        if (
            not isinstance(prov, dict)
            or prov.get("label_variant") != "L1-PI"
            or prov.get("reserve_observed") is not False
        ):
            raise SchemaMismatch(f"{where}: backfill rows need provenance label_variant L1-PI, reserve_observed false")
        if r["s"] != r["t0"] or any(r[k] is not None for k in ("model", "p_death", "p_a", "p_b")):
            raise SchemaMismatch(f"{where}: backfill rows have s = t0 and no model or probabilities")
        # `status` is strict L1 (never "alive": reserve was not observed); the L1-PI outcome is provenance.status_pi.
        if r["status"] == "alive" or prov.get("status_pi") not in STATUSES:
            raise SchemaMismatch(f"{where}: backfill status is strict L1 (dead | unresolvable) with status_pi set")
        if (r["status"] == "dead") != (prov["status_pi"] == "dead"):
            raise SchemaMismatch(f"{where}: backfill status dead iff status_pi dead")
    f = r["features"]
    if not isinstance(f, dict) or set(f) != set(F1_FEATURES):
        raise SchemaMismatch(f"{where}: features must have exactly the F1 names")
    for name, v in f.items():
        if v is not None and (not isinstance(v, int | float) or isinstance(v, bool) or not np.isfinite(v)):
            raise SchemaMismatch(f"{where}: feature {name} must be a finite number or null")
    return r


def rows_to_frame(rows: list[dict[str, Any]], *, allow_backfill: bool = False) -> pl.DataFrame:
    """Validated rows → DataFrame: meta columns, `source`, and one Float64 column per F1 feature (NaN for null).

    Raises SchemaMismatch on backfill rows unless `allow_backfill` (protocol P1 §6: forward rows only)."""
    for i, r in enumerate(rows, 1):
        _check_row(r, i)
        if not allow_backfill and r.get("source", "forward") == "backfill":
            raise SchemaMismatch(
                f"line {i}: backfill row (ADR 007); P1 §6 trains on forward rows only — pass allow_backfill explicitly"
            )
    ids = [r["prediction_id"] for r in rows]
    if len(set(ids)) != len(ids):
        raise SchemaMismatch("prediction_id is not unique")
    data: dict[str, Any] = {k: [r[k] for r in rows] for k in META_COLUMNS}
    data["source"] = [r.get("source", "forward") for r in rows]
    for name in F1_FEATURES:
        data[name] = [np.nan if r["features"][name] is None else float(r["features"][name]) for r in rows]
    schema = {**META_COLUMNS, "source": pl.String, **dict.fromkeys(F1_FEATURES, pl.Float64)}
    df = pl.DataFrame(data, schema=schema)
    # Features are NaN for missing (never polars null); y is null for unresolvable rows.
    return df.with_columns(
        pl.when(pl.col("status") == "dead")
        .then(1)
        .when(pl.col("status") == "alive")
        .then(0)
        .otherwise(None)
        .cast(pl.Int8)
        .alias("y")
    )


def read_jsonl(path: Path) -> list[dict[str, Any]]:
    """Rows of a JSONL file (`.gz` is decompressed)."""
    rows: list[dict[str, Any]] = []
    opener = gzip.open if path.suffix == ".gz" else open
    with opener(path, "rt") as fh:
        for i, line in enumerate(fh, 1):
            if line.strip():
                try:
                    rows.append(json.loads(line))
                except json.JSONDecodeError as exc:
                    raise SchemaMismatch(f"line {i}: invalid JSON ({exc})") from exc
    return rows


def load_rows(path: Path, *, allow_backfill: bool = False) -> pl.DataFrame:
    return rows_to_frame(read_jsonl(path), allow_backfill=allow_backfill)


def write_rows(rows: list[dict[str, Any]], path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w") as fh:
        for r in rows:
            fh.write(json.dumps(r, allow_nan=False, separators=(",", ":")) + "\n")


@dataclass(frozen=True)
class XY:
    x: npt.NDArray[np.float64]
    y: npt.NDArray[np.int8]


def matrix(df: pl.DataFrame) -> npt.NDArray[np.float64]:
    """Feature matrix in F1 order (NaN = missing)."""
    return df.select(F1_FEATURES).to_numpy().astype(np.float64)


def xy(df: pl.DataFrame) -> XY:
    """Resolved rows only (unresolvable rows are dropped)."""
    r = df.filter(pl.col("y").is_not_null())
    return XY(matrix(r), r["y"].to_numpy().astype(np.int8))
