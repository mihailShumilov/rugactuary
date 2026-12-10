"""Release gates for a model.json (ADR 011), checked before its `RA1|model` memo and before any validation scoring.

Every gate reads the model.json alone (card, cut rule, calibration map): none uses validation-fold rows or model
scores, so running them does not spend the validation fold (§6). The nightly pipeline sends a memo only when
`check_gates` returns no failures; the TS parity test (golden vectors) is a separate gate run in CI.
"""

import argparse
import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

GATE_HEAD = "24"
LEVEL_CEILING = 0.98
MIN_LEVELS = 5
REQUIRED_RULE = "cal20-latest (ADR 011)"
ANALYSIS_AT = datetime(2026, 12, 15, tzinfo=UTC)  # protocol §7; ADR 010: no trained 72 h head before it
P_CLIP = (0.001, 0.999)  # core clips every p_death to this range (packages/core/src/model.ts)


def _clip(y: float) -> float:
    return min(P_CLIP[1], max(P_CLIP[0], y))


def calibration_levels(model: dict[str, Any], head: str = GATE_HEAD, below: float = LEVEL_CEILING) -> list[float]:
    """Distinct committed values of the isotonic map (`calibration.y` clipped as core clips p, 6 dp) below `below`
    for a trained head; [] otherwise."""
    h = model.get("heads", {}).get(head, {})
    cal = h.get("calibration") if isinstance(h, dict) else None
    if not isinstance(cal, dict) or cal.get("kind") != "isotonic":
        return []
    return sorted({round(_clip(float(y)), 6) for y in cal.get("y", []) if _clip(float(y)) < below})


def check_gates(model: dict[str, Any], now: datetime | None = None) -> list[str]:
    """Returns the failed gates (empty = release allowed). `now` is the gate time (default: the current UTC time):
    what matters is when the memo would be sent, not a timestamp written into the model."""
    now = now or datetime.now(UTC)
    fails: list[str] = []
    if model.get("kind") == "rates":
        fails.append("kind is rates (protocol §7: no rate table after a trained model)")
    head = model.get("heads", {}).get(GATE_HEAD, {})
    if not isinstance(head, dict) or head.get("kind") == "baseline_a":
        fails.append(f"{GATE_HEAD} h head is not trained (protocol §7 requires it)")
    card = model.get("card", {})
    data = card.get("data", {}) if isinstance(card, dict) else {}
    if not isinstance(data, dict) or data.get("synthetic") is not False:
        fails.append("card.data.synthetic is not false")
    if not isinstance(data, dict) or data.get("backfill_rows", 1) != 0:
        fails.append("card reports backfill rows (ADR 007)")
    rule = card.get("splits", {}).get("cut_rule", {}) if isinstance(card, dict) else {}
    if not isinstance(rule, dict) or rule.get("rule") != REQUIRED_RULE:
        fails.append(f"cut rule is not {REQUIRED_RULE}")
    elif int(rule.get("min_validation_pools", 0)) < 100:
        fails.append("fewer than 100 validation pools required by the cut rule")
    if now < ANALYSIS_AT:
        for h in ("72", "168"):
            hh = model.get("heads", {}).get(h, {})
            if not isinstance(hh, dict) or hh.get("kind") != "baseline_a":
                fails.append(f"{h} h head is trained before the analysis time (ADR 010 pre-declaration)")
    levels = calibration_levels(model)
    if len(levels) < MIN_LEVELS:
        fails.append(
            f"{GATE_HEAD} h isotonic map has {len(levels)} distinct levels below {LEVEL_CEILING} (< {MIN_LEVELS}): "
            f"{levels}"
        )
    return fails


def add_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("model", type=Path, help="model.json to check")


def run(args: argparse.Namespace) -> int:
    model = json.loads(args.model.read_text())
    fails = check_gates(model)
    print(
        json.dumps(
            {
                "model_hash": model.get("model_hash"),
                "levels_below_ceiling": calibration_levels(model),
                "pass": not fails,
                "failures": fails,
            }
        )
    )
    return 0 if not fails else 1
