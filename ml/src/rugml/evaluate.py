"""`rugml evaluate`: out-of-sample validation (protocol P1 §6–§8) of an exported model.json → report.json.

- Folds come from the cut times inside model.json (covered by model_hash); they cannot be passed on the command line.
- The validation fold is scored once per model hash: the committed ledger
  (docs/decisions/data/validation-ledger.json) records every scored hash with the signature of its `RA1|model`
  memo (required: the hash must be on-chain before its validation fold is scored, §6) and a second run refuses.
- Per head: Main, baseline A and baseline B scored as committed (round(clip(p, 0.001, 0.999), 6)), Brier / log loss /
  AUC / ECE, reliability bins, pool-bootstrap 95% CIs and paired ΔBrier vs A and B. A head with < 100 validation
  pools is "not yet evaluable"; a cell below the §7 minimum sample shows only n and events ("insufficient sample").
- Sensitivity (§3): Brier with `delisted` deaths counted as alive.
"""

import argparse
import hashlib
import json
import re
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import numpy as np
import numpy.typing as npt
import polars as pl

from rugml.dataset import HEADS_H, load_rows, matrix
from rugml.infer import clip_p, load_model, predict
from rugml.metrics import brier, equal_mass_bins, point_metrics, pool_bootstrap, sample_check
from rugml.splits import Cuts, fold

MIN_VALIDATION_POOLS = 100
DEFAULT_LEDGER = Path(__file__).resolve().parents[3] / "docs" / "decisions" / "data" / "validation-ledger.json"
MEMO_SIG = re.compile(r"^[1-9A-HJ-NP-Za-km-z]{64,88}$")


def committed_p(p: float) -> float:
    """The probability as a prediction record commits it (protocol §2, rounding before hashing)."""
    return round(clip_p(p), 6)


class AlreadyScored(RuntimeError):
    pass


def _r(x: float) -> float | None:
    return None if not np.isfinite(x) else round(float(x), 6)


Arr = npt.NDArray[np.float64]
Idx = npt.NDArray[np.int64]


def _brier_stat(p: Arr, y: Arr) -> Callable[[Idx], float]:
    return lambda idx: brier(p[idx], y[idx])


def _delta_stat(pm: Arr, po: Arr, y: Arr) -> Callable[[Idx], float]:
    """Paired: both models scored on the same resampled rows."""
    return lambda idx: brier(pm[idx], y[idx]) - brier(po[idx], y[idx])


def evaluate_head(model: dict[str, Any], val: pl.DataFrame, h: int) -> dict[str, Any]:
    v = val.filter(pl.col("y").is_not_null())
    pools = v["pool"].to_list()
    if len(set(pools)) < MIN_VALIDATION_POOLS:
        return {"status": "not yet evaluable", "rows": v.height, "pools": len(set(pools))}
    x = matrix(v)
    y = v["y"].to_numpy().astype(np.float64)
    y_sens = np.where(v["death_reason"].to_numpy() == "delisted", 0.0, y)
    ids = v["prediction_id"].to_list()
    preds = [
        predict(model, h, d, o, [float(t) for t in xi])
        for d, o, xi in zip(v["dex"].to_list(), v["offset_h"].to_list(), x, strict=True)
    ]
    cols: dict[str, npt.NDArray[np.float64]] = {
        "main": np.array([committed_p(p.p) for p in preds]),
        "baseline_a": np.array([committed_p(p.p_a) for p in preds]),
    }
    if all(p.p_b is not None for p in preds):
        cols["baseline_b"] = np.array([committed_p(p.p_b) for p in preds if p.p_b is not None], dtype=np.float64)
    check = sample_check(y, pools)
    out: dict[str, Any] = {"status": "evaluated", "sample": check}
    if not check["sufficient"]:
        out["status"] = "insufficient sample"
        return out
    models: dict[str, Any] = {}
    for name, p in cols.items():
        m = {k: _r(val_) for k, val_ in point_metrics(p, y, ids).items()}
        ci = pool_bootstrap(pools, _brier_stat(p, y))
        models[name] = {
            **m,
            "brier_ci95": {k: _r(val_) for k, val_ in ci.items()},
            "brier_delisted_alive": _r(brier(p, y_sens)),
        }
    out["models"] = models
    out["paired_delta_brier"] = {}
    for other in ("baseline_a", "baseline_b"):
        if other not in cols:
            continue
        pm, po = cols["main"], cols[other]
        delta = brier(pm, y) - brier(po, y)
        ci = pool_bootstrap(pools, _delta_stat(pm, po, y))
        out["paired_delta_brier"][f"main_minus_{other}"] = {
            "delta": _r(delta),
            "ci95": {k: _r(c) for k, c in ci.items()},
        }
    out["reliability_main"] = [
        {"n": b.n, "mean_p": _r(b.mean_p), "mean_y": _r(b.mean_y)} for b in equal_mass_bins(cols["main"], y, ids)
    ]
    out["note"] = "descriptive; the only confirmatory test is protocol P1 §7 on the forward committed track record"
    return out


def evaluate(model: dict[str, Any], df: pl.DataFrame) -> dict[str, Any]:
    s = model.get("splits")
    if s is None:
        raise ValueError("model.json has no splits (a rates model has no validation fold)")
    cuts = Cuts(s["T_a"], s["T_cut"], s["T_end"])
    heads = {str(h): evaluate_head(model, fold(df.filter(pl.col("h") == h), cuts, "validation"), h) for h in HEADS_H}
    return {
        "format": "rug-actuary-report/v1",
        "model_hash": model["model_hash"],
        "model_id": model.get("model_id"),
        "splits": cuts.as_json(),
        "heads": heads,
    }


def _ledger_add(
    ledger: Path, model_hash: str, report_sha: str, memo_sig: str, memo_block_time: int | None = None
) -> None:
    data = json.loads(ledger.read_text()) if ledger.exists() else {}
    if model_hash in data:
        raise AlreadyScored(f"validation fold already scored for {model_hash} at {data[model_hash]['scored_at']}")
    data[model_hash] = {
        "scored_at": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "report_sha256": report_sha,
        "model_memo_sig": memo_sig,
        **({} if memo_block_time is None else {"model_memo_block_time": memo_block_time}),
    }
    ledger.parent.mkdir(parents=True, exist_ok=True)
    ledger.write_text(json.dumps(data, indent=1, sort_keys=True) + "\n")


def add_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--model", type=Path, required=True)
    p.add_argument("--data", type=Path, required=True)
    p.add_argument("--out", type=Path, required=True, help="report.json")
    p.add_argument("--ledger", type=Path, default=DEFAULT_LEDGER)
    p.add_argument(
        "--model-memo-sig", required=True, help="signature of the RA1|model memo tx that committed this model hash"
    )
    p.add_argument(
        "--model-memo-block-time", type=int, help="block_time (unix s) of that memo tx; must precede scoring (ADR 004)"
    )


def run(args: argparse.Namespace) -> int:
    if not MEMO_SIG.match(args.model_memo_sig):
        raise ValueError("--model-memo-sig must be a base58 Solana transaction signature")
    if args.model_memo_block_time is not None and args.model_memo_block_time >= datetime.now(UTC).timestamp():
        raise ValueError("--model-memo-block-time must precede scoring")
    model = load_model(args.model)
    ledger: Path = args.ledger
    if ledger.exists() and model["model_hash"] in json.loads(ledger.read_text()):
        raise AlreadyScored(f"validation fold already scored for {model['model_hash']} (ledger {ledger})")
    report = evaluate(model, load_rows(args.data))
    text = json.dumps(report, allow_nan=False, indent=1) + "\n"
    _ledger_add(
        ledger,
        model["model_hash"],
        hashlib.sha256(text.encode()).hexdigest(),
        args.model_memo_sig,
        args.model_memo_block_time,
    )
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(text)
    print(json.dumps({"out": str(args.out), "heads": {h: r["status"] for h, r in report["heads"].items()}}))
    return 0
