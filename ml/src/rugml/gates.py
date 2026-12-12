"""Release gates for a model.json (ADR 011, 012), checked before its `RA1|model` memo and before any validation scoring.

Every gate reads the model.json alone (card, cut rule, calibration map): none uses validation-fold rows or model
scores, so running them does not spend the validation fold (§6). The nightly pipeline sends a memo only when
`check_gates` returns no failures; the TS parity test (golden vectors) is a separate gate run in CI.
"""

import argparse
import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from rugml.splits import CAL20_MINS, CAL_POOL_PERCENT

GATE_HEAD = "24"
LEVEL_CEILING = 0.98
MIN_LEVELS = 5
RULES = ("cal20pct (ADR 012)", "cal20-latest (ADR 011)")  # the first is the current one
REQUIRED_RULE = RULES[0]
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


def _adr012_failures(model: dict[str, Any], rule: dict[str, Any]) -> list[str]:
    """What ADR 012 fixes beyond the rule's name: only the 24 h head is trained, losses come from it, and the card
    shows the declared thresholds and a calibration share of at least 20%."""
    fails = [
        f"{h} h head is trained (ADR 012 trains the 24 h head only)"
        for h in ("72", "168")
        if model.get("heads", {}).get(h, {}).get("kind") != "baseline_a"
    ]
    if model.get("loss_head") != 24:
        fails.append("loss_head is not 24 (ADR 012)")
    pools = rule.get("fold_pools", {})
    n_tr, n_cal = int(pools.get("train", 0)), int(pools.get("calibration", 0))
    if rule.get("calibration_pool_percent") != CAL_POOL_PERCENT or 100 * n_cal < CAL_POOL_PERCENT * max(
        1, n_tr + n_cal
    ):
        fails.append(f"the calibration fold holds less than {CAL_POOL_PERCENT}% of the pools")
    tr, tr_c, cal, cal_c = CAL20_MINS
    if rule.get("minimums") != {
        "train": tr,
        "train_per_class": tr_c,
        "calibration": cal,
        "calibration_per_class": cal_c,
    }:
        fails.append("the fold minimums differ from ADR 012")
    return fails


def check_gates(model: dict[str, Any], now: datetime | None = None, required_rule: str = REQUIRED_RULE) -> list[str]:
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
    if not isinstance(rule, dict) or rule.get("rule") != required_rule:
        fails.append(f"cut rule is not {required_rule}")
    elif int(rule.get("min_validation_pools", 0)) < 100:
        fails.append("fewer than 100 validation pools required by the cut rule")
    if required_rule == REQUIRED_RULE:
        fails += _adr012_failures(model, rule if isinstance(rule, dict) else {})
    if now < ANALYSIS_AT:
        if required_rule == REQUIRED_RULE:
            fails.append("no model is released under ADR 012 before the analysis time (ADR 011: one shot)")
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
    p.add_argument("--rule", choices=RULES, default=REQUIRED_RULE, help="cut rule the card must name")


def run(args: argparse.Namespace) -> int:
    model = json.loads(args.model.read_text())
    fails = check_gates(model, required_rule=args.rule)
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
