import copy
import re
from pathlib import Path
from typing import Any

import polars as pl
import pytest

from rugml.baseline_a import fit_rates, rate_for
from rugml.dataset import F1_FEATURES, SchemaMismatch, rows_to_frame, window_end
from rugml.splits import Cuts, SplitError, assign_folds, inner_holdout, propose_cuts
from rugml.synth import generate

FEATURES_TS = Path(__file__).resolve().parents[2] / "packages" / "core" / "src" / "features.ts"


def test_f1_order_matches_core() -> None:
    src = FEATURES_TS.read_text()
    block = src.split("export const F1_FEATURES = [", 1)[1].split("] as const", 1)[0]
    assert tuple(re.findall(r'"([a-z0-9_]+)"', block)) == F1_FEATURES
    assert len(F1_FEATURES) == 39


@pytest.fixture(scope="module")
def rows() -> list[dict[str, Any]]:
    return generate(n_pools=200, days=20)


def test_synthetic_rows_validate(rows: list[dict[str, Any]]) -> None:
    df = rows_to_frame(rows)
    assert df.height == len(rows)
    assert df.filter(pl.col("status") == "unresolvable")["y"].null_count() > 0
    assert df["dev_sold_frac"].is_nan().any()  # NaN survives as NaN, not null
    assert generate(n_pools=200, days=20) == rows  # deterministic


@pytest.mark.parametrize(
    "mutate",
    [
        lambda r: r["features"].pop("age_h"),
        lambda r: r["features"].__setitem__("age_h", "1"),
        lambda r: r.__setitem__("e", r["e"] + 1),
        lambda r: r.__setitem__("dex", "raydium"),
        lambda r: r.__setitem__("h", 48),
        lambda r: r.__setitem__("t0", r["s"] + 1),
        lambda r: r.__setitem__("extra", 1),
    ],
)
def test_schema_rejects(rows: list[dict[str, Any]], mutate: Any) -> None:
    bad = copy.deepcopy(rows[:3])
    mutate(bad[0])
    with pytest.raises(SchemaMismatch):
        rows_to_frame(bad)


def test_window_end_floors_to_hour() -> None:
    assert window_end(3600 * 10 + 59, 24) == 3600 * 34


def test_folds_follow_protocol_6(rows: list[dict[str, Any]]) -> None:
    df = rows_to_frame(rows)
    cuts = propose_cuts(df)
    f = assign_folds(df, cuts)
    tr, cal, val = (f.filter(pl.col("fold") == k) for k in ("train", "calibration", "validation"))
    assert (tr["pool_created_at"] < cuts.T_a).all() and (tr["e"] <= cuts.T_a).all()
    assert cal["pool_created_at"].is_between(cuts.T_a, cuts.T_cut, closed="left").all()
    assert (cal["e"] <= cuts.T_cut).all()
    assert (val["pool_created_at"] >= cuts.T_cut).all() and (val["e"] <= cuts.T_end).all()
    pools = [set(x["pool"].to_list()) for x in (tr, cal, val)]
    assert not (pools[0] & pools[1] or pools[0] & pools[2] or pools[1] & pools[2])
    with pytest.raises(SplitError):
        Cuts(10, 10, 5)


def test_inner_holdout_is_pool_grouped_and_later(rows: list[dict[str, Any]]) -> None:
    df = rows_to_frame(rows)
    a, b = inner_holdout(df, 0.2)
    assert not set(a["pool"]) & set(b["pool"])
    assert a["pool_created_at"].max() <= b["pool_created_at"].min()  # type: ignore[operator]


def test_baseline_a_cells_and_fallbacks(rows: list[dict[str, Any]]) -> None:
    df = rows_to_frame(rows)
    rates = fit_rates(df)
    r = df.filter(pl.col("y").is_not_null() & (pl.col("h") == 24))
    assert rates["24"]["n"] == r.height
    assert rates["24"]["p"] == round(float(r["y"].mean()), 6)  # type: ignore[arg-type]
    small = {"24": {"p": 0.4, "n": 100}, "24|pumpswap": {"p": 0.5, "n": 29}, "24|pumpswap|1": {"p": 0.6, "n": 30}}
    assert rate_for(small, 24, "pumpswap", 1) == (0.6, "24|pumpswap|1")  # type: ignore[arg-type]
    assert rate_for(small, 24, "pumpswap", 6) == (0.4, "24")  # type: ignore[arg-type]
