"""Inference from an exported model.json — the Python reference of core `predictHead` (model.ts).

Evaluation and golden vectors use this, so they score exactly the artifact that is hashed and shipped.
"""

from dataclasses import dataclass
from pathlib import Path
from typing import Any

from rugml.baseline_a import Cell, rate_for
from rugml.calibrate import Isotonic, isotonic_eval, sigmoid
from rugml.jcs import loads_js, model_hash
from rugml.lgbm import lgbm_raw
from rugml.logistic import LogisticParams, logistic_raw

P_DEATH_MIN, P_DEATH_MAX = 0.001, 0.999


class ModelError(ValueError):
    pass


def load_model(path: Path) -> dict[str, Any]:
    m: dict[str, Any] = loads_js(path.read_text())
    if model_hash(m) != m.get("model_hash"):
        raise ModelError("model_hash does not match the model content")
    return m


def clip_p(p: float) -> float:
    return min(P_DEATH_MAX, max(P_DEATH_MIN, p))


@dataclass(frozen=True)
class Scored:
    raw: float
    p_raw: float
    p_cal: float


def score_head_model(head: dict[str, Any], x: list[float]) -> Scored | None:
    """Main or baseline B head → raw score, sigmoid, isotonic. None for a `baseline_a` head."""
    kind = head.get("kind", "logistic")
    if kind == "baseline_a":
        return None
    if kind == "lightgbm":
        raw = lgbm_raw(head["lightgbm"], x)
    elif kind == "logistic":
        params: LogisticParams = head["logistic"]
        raw = logistic_raw(params, x)
    else:
        raise ModelError(f"unknown head kind {kind}")
    p_raw = sigmoid(raw)
    cal: Isotonic = head["calibration"]
    return Scored(raw, p_raw, isotonic_eval(cal, p_raw))


@dataclass(frozen=True)
class Prediction:
    p: float
    p_a: float
    p_b: float | None


def predict(model: dict[str, Any], h: int, dex: str, offset_h: int, x: list[float]) -> Prediction:
    if model["kind"] == "rates":
        r, _ = rate_for(model["rates"], h, dex, offset_h)
        return Prediction(clip_p(r), clip_p(r), None)
    rates: dict[str, Cell] = model["baseline_a"]["rates"]
    p_a = clip_p(rate_for(rates, h, dex, offset_h)[0])
    s = score_head_model(model["heads"][str(h)], x)
    p = p_a if s is None else clip_p(s.p_cal)
    if model["kind"] == "logistic":
        return Prediction(p, p_a, None if s is None else p)
    b_head = model.get("baseline_b", {}).get("heads", {}).get(str(h))
    b = score_head_model(b_head, x) if b_head is not None else None
    return Prediction(p, p_a, None if b is None else clip_p(b.p_cal))
