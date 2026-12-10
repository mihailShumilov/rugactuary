import copy
import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import polars as pl
import pytest

from rugml.dataset import rows_to_frame
from rugml.gates import calibration_levels, check_gates
from rugml.splits import Cuts, SplitError, assign_folds, cuts_cal20_latest
from rugml.synth import generate

M1 = Path(__file__).resolve().parents[2] / "docs" / "decisions" / "data" / "m1" / "model.json"


@pytest.fixture(scope="module")
def m1() -> dict[str, Any]:
    return json.loads(M1.read_text())


def _passing(m1: dict[str, Any]) -> dict[str, Any]:
    m = copy.deepcopy(m1)
    m["card"]["splits"]["cut_rule"] = {"rule": "cal20-latest (ADR 011)", "min_validation_pools": 100}
    m["heads"]["24"]["calibration"] = {
        "kind": "isotonic",
        "x": [0.1, 0.3, 0.5, 0.7, 0.8, 0.9],
        "y": [0.1, 0.25, 0.4, 0.55, 0.7, 0.999],
    }
    return m


def test_m1_fails_level_and_rule_gates(m1: dict[str, Any]) -> None:
    assert calibration_levels(m1) == [0.2, 0.833333]
    fails = check_gates(m1)
    assert any("cut rule" in f for f in fails)
    assert any("distinct levels" in f for f in fails)


def test_passing_model(m1: dict[str, Any]) -> None:
    m = _passing(m1)
    assert calibration_levels(m) == [0.1, 0.25, 0.4, 0.55, 0.7]
    assert check_gates(m) == []


@pytest.mark.parametrize(
    "mutate, needle",
    [
        (lambda m: m.update(kind="rates"), "rates"),
        (lambda m: m["heads"].update({"24": {"kind": "baseline_a"}}), "not trained"),
        (lambda m: m["card"]["data"].update(synthetic=True), "synthetic"),
        (lambda m: m["card"]["data"].update(backfill_rows=3), "backfill"),
        (lambda m: m["card"]["splits"]["cut_rule"].update(min_validation_pools=0), "validation pools"),
        (lambda m: m["heads"]["24"]["calibration"].update(y=[0.1, 0.2, 0.2, 0.3, 0.99, 0.999]), "distinct levels"),
    ],
)
def test_each_gate_fails_alone(m1: dict[str, Any], mutate: Any, needle: str) -> None:
    m = _passing(m1)
    mutate(m)
    fails = check_gates(m)
    assert len(fails) >= 1 and any(needle in f for f in fails)


def _counts(df: pl.DataFrame, cuts: Cuts, name: str) -> tuple[int, int]:
    r = assign_folds(df.filter((pl.col("h") == 24) & pl.col("y").is_not_null()), cuts).filter(pl.col("fold") == name)
    d = int(r["y"].sum() or 0)
    return r.height, min(d, r.height - d)


def test_cal20_latest_is_the_latest_qualifying_hour() -> None:
    df = rows_to_frame(generate(n_pools=600, days=20))
    cuts, rule = cuts_cal20_latest(df, min_validation_pools=20)
    assert rule["rule"] == "cal20-latest (ADR 011)"
    tr, cal = _counts(df, cuts, "train"), _counts(df, cuts, "calibration")
    assert tr[0] >= 100 and tr[1] >= 10 and cal[0] >= 50 and cal[1] >= 20
    if cuts.T_a + 3600 < cuts.T_cut:
        later = Cuts(cuts.T_a + 3600, cuts.T_cut, cuts.T_end)
        tr2, cal2 = _counts(df, later, "train"), _counts(df, later, "calibration")
        assert not (tr2[0] >= 100 and tr2[1] >= 10 and cal2[0] >= 50 and cal2[1] >= 20)


def test_cal20_latest_refuses_when_too_few_survivors() -> None:
    df = rows_to_frame(generate(n_pools=60, days=6))
    with pytest.raises(SplitError):
        cuts_cal20_latest(df, min_validation_pools=10)


def test_trained_72h_head_fails_before_analysis_time(m1: dict[str, Any]) -> None:
    m = _passing(m1)
    m["heads"]["72"] = copy.deepcopy(m["heads"]["24"])
    before, after = datetime(2026, 12, 14, 23, 59, tzinfo=UTC), datetime(2026, 12, 15, tzinfo=UTC)
    assert any("72 h head is trained" in f for f in check_gates(m, now=before))
    m["trained_at"] = "2026-12-16T03:30:00Z"  # a written timestamp does not open the gate early
    assert any("72 h head is trained" in f for f in check_gates(m, now=before))
    assert check_gates(m, now=after) == []


def test_levels_count_committed_values_after_the_clip(m1: dict[str, Any]) -> None:
    m = _passing(m1)
    m["heads"]["24"]["calibration"]["y"] = [0.0, 0.0002, 0.0005, 0.001, 0.3, 1.0]
    assert calibration_levels(m) == [0.001, 0.3]
    assert any("distinct levels" in f for f in check_gates(m))
