"""`rugml export`: fitted.json + losses → model.json (`rug-actuary-model/v1`, BUILD_SPEC §7.6) with model_hash.

One model.json carries all three heads (the engine loads one model per MODEL_HASH and predicts every head):

- kind "lightgbm": `heads[h]` is `{kind: "lightgbm", lightgbm: <trimmed dump>, calibration}` or
  `{kind: "baseline_a"}`; the frozen baseline B is `baseline_b.heads[h]`.
- kind "logistic" (baseline B shipped as the main model, protocol §9 "best-calibrated"): `heads[h]` is
  `{kind: "logistic", logistic, calibration}` or `{kind: "baseline_a"}`; p_b is its own p, so no baseline_b.

Both embed the frozen baseline A (`baseline_a.rates`) and the cut times (`splits`), all covered by model_hash =
sha256(JCS(model.json without model_hash)).
"""

import argparse
import json
from pathlib import Path
from typing import Any

from rugml import MODEL_FORMAT
from rugml.jcs import canonicalize, model_hash


class ExportError(ValueError):
    pass


def _check_loss(name: str, t: Any) -> None:
    if not isinstance(t, dict) or set(t) != {"by_cohort", "default"}:
        raise ExportError(f"{name}: need {{by_cohort, default}}")
    for v in [t["default"], *t["by_cohort"].values()]:
        if not isinstance(v, int | float) or not 0 <= v <= 1:
            raise ExportError(f"{name}: values must be in [0, 1]")


def check_no_backfill(fitted: dict[str, Any]) -> None:
    """ADR 007 ruling: backfill rows are descriptive only. A fitted card that saw any backfill row is not exportable."""
    data = fitted.get("card", {}).get("data", {})
    n = data.get("backfill_rows", 0) if isinstance(data, dict) else 0
    if not isinstance(n, int) or n != 0 or "protocol_deviation" in data:
        raise ExportError("fitted card reports backfill rows (ADR 007: descriptive only); refusing to export")


def build_model(
    fitted: dict[str, Any],
    losses: dict[str, Any],
    model_id: str,
    trained_at: str,
    kind: str = "lightgbm",
    notes: dict[str, Any] | None = None,
) -> dict[str, Any]:
    check_no_backfill(fitted)
    loss_head = losses.get("card", {}).get("head")
    if loss_head not in (24, 72, 168):
        raise ExportError("losses card lacks `head` (use `rugml losses`)")
    _check_loss("lgd", losses.get("lgd"))
    _check_loss("lgd_p90", losses.get("lgd_p90"))
    _check_loss("survivor_loss", losses.get("survivor_loss"))
    if kind == "lightgbm":
        heads = fitted["heads"]
        extra: dict[str, Any] = {"baseline_b": fitted["baseline_b"]}
    elif kind == "logistic":
        heads = {
            h: ({"kind": "logistic", **b} if (b := fitted["baseline_b"]["heads"].get(h)) else {"kind": "baseline_a"})
            for h in fitted["heads"]
        }
        extra = {}
    else:
        raise ExportError(f"unknown kind {kind}")
    body: dict[str, Any] = {
        "format": MODEL_FORMAT,
        "model_id": model_id,
        "kind": kind,
        "feature_version": fitted["feature_version"],
        "label_version": fitted["label_version"],
        "features": fitted["features"],
        "heads": heads,
        "baseline_a": fitted["baseline_a"],
        **extra,
        "splits": fitted["splits"],
        "loss_head": loss_head,
        "lgd": losses["lgd"],
        "lgd_p90": losses["lgd_p90"],
        "survivor_loss": losses["survivor_loss"],
        **({"allow_small_head_cells": True} if fitted.get("allow_small_head_cells") else {}),
        "trained_at": trained_at,
        "card": {
            **fitted["card"],
            "model_id": model_id,
            "kind": kind,
            "losses": {"note": losses.get("note", ""), **losses.get("card", {})},
            **({"notes": notes} if notes else {}),
        },
    }
    canonicalize(body)  # raises on any non-JSON value before hashing
    return {**body, "model_hash": model_hash(body)}


def write_model(model: dict[str, Any], path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(model, allow_nan=False, separators=(",", ":")) + "\n")


def add_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--fitted", type=Path, required=True)
    p.add_argument(
        "--loss", type=Path, required=True, help="`rugml losses` output: {lgd, lgd_p90, survivor_loss[, note, card]}"
    )
    p.add_argument("--model-id", required=True)
    p.add_argument("--trained-at", required=True, help="ISO-8601 time written into model.json")
    p.add_argument("--kind", choices=["lightgbm", "logistic"], default="lightgbm")
    p.add_argument("--notes", type=Path, help="JSON object copied into card.notes (covered by model_hash)")
    p.add_argument("--out", type=Path, required=True)


def run(args: argparse.Namespace) -> int:
    fitted = json.loads(args.fitted.read_text())
    notes = json.loads(args.notes.read_text()) if args.notes else None
    if notes is not None and not isinstance(notes, dict):
        raise ExportError("--notes must be a JSON object")
    model = build_model(fitted, json.loads(args.loss.read_text()), args.model_id, args.trained_at, args.kind, notes)
    write_model(model, args.out)
    print(json.dumps({"out": str(args.out), "model_hash": model["model_hash"]}))
    return 0
