"""Rule S1 (ADR 004): losses come from the head whose p feeds EL; export records it as loss_head."""

from typing import Any

import polars as pl
import pytest

from rugml.dataset import rows_to_frame
from rugml.export import ExportError, build_model
from rugml.losses import estimate_for_model
from rugml.splits import propose_cuts
from rugml.synth import generate


@pytest.fixture(scope="module")
def df() -> pl.DataFrame:
    return rows_to_frame(generate(n_pools=400, days=30))


def _fitted(df: pl.DataFrame, placeholders: dict[str, str] | None = None) -> dict[str, Any]:
    return {"splits": propose_cuts(df).as_json(), "card": {"placeholder_heads": placeholders or {}}}


def test_default_head_72(df: pl.DataFrame) -> None:
    out = estimate_for_model(df, _fitted(df))
    assert out["card"]["head"] == 72 and "fallback_reason" not in out["card"]


def test_placeholder_72_falls_back_to_24(df: pl.DataFrame) -> None:
    out = estimate_for_model(df, _fitted(df, {"72": "copy of 24 h baseline A (no resolved train rows)"}))
    assert out["card"]["head"] == 24
    assert out["card"]["requested_head"] == 72 and "placeholder" in out["card"]["fallback_reason"]


def test_no_72_rows_falls_back_to_24(df: pl.DataFrame) -> None:
    sub = df.filter(pl.col("h") == 24)
    out = estimate_for_model(sub, _fitted(sub))
    assert out["card"]["head"] == 24 and "dead and alive" in out["card"]["fallback_reason"]


def test_cohort_flags_lgd_below_survivor_loss(df: pl.DataFrame) -> None:
    flags = estimate_for_model(df, _fitted(df))["card"]["lgd_below_survivor_loss"]
    assert "default" in flags and "pumpswap|SOL" in flags
    assert all(isinstance(v["lgd_below"], bool) for v in flags.values())
    assert flags["default"]["lgd_below"] is False  # synthetic: deaths lose far more than survivors


def test_export_writes_loss_head(df: pl.DataFrame) -> None:
    losses = estimate_for_model(df, _fitted(df, {"72": "x"}))
    fitted = {
        "heads": {},
        "baseline_a": {},
        "baseline_b": {"heads": {}},
        "splits": {},
        "card": {},
        "feature_version": "F1",
        "label_version": "L1",
        "features": [],
    }
    m = build_model(fitted, losses, "T", "2026-12-03T00:00:00Z")
    assert m["loss_head"] == 24
    with pytest.raises(ExportError, match="head"):
        build_model(fitted, {**losses, "card": {}}, "T", "2026-12-03T00:00:00Z")
