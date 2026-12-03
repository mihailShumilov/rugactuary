"""Model-critic fixes (ADR 004): placeholder heads, purged inner hold-out with a fallback, calibration class
minimum, committed-p scoring, ledger location."""

import dataclasses
from pathlib import Path

import polars as pl
import pytest

from rugml.baseline_a import copy_head
from rugml.dataset import rows_to_frame
from rugml.evaluate import DEFAULT_LEDGER, committed_p
from rugml.lgbm import fit_main, load_config
from rugml.splits import Cuts, inner_holdout, propose_cuts
from rugml.synth import generate
from rugml.train import _trainable, train

ML = Path(__file__).resolve().parents[1]
CFG = load_config(ML / "config" / "main-f1.json", ML / "config" / "monotone-f1.json")
META = {"file": "x", "sha256": "0" * 64, "rows": 0, "synthetic": True}


@pytest.fixture(scope="module")
def df() -> pl.DataFrame:
    return rows_to_frame(generate(n_pools=600, days=30))


def test_copy_head_relabels_keys() -> None:
    rates = {"24": {"p": 0.3, "n": 40}, "24|pumpswap|1": {"p": 0.5, "n": 31}, "72": {"p": 0.9, "n": 5}}
    assert copy_head(rates, 24, 168) == {"168": {"p": 0.3, "n": 40}, "168|pumpswap|1": {"p": 0.5, "n": 31}}  # type: ignore[arg-type]


@pytest.mark.parametrize("keep", [(24,), (24, 72)])
def test_heads_without_train_rows_get_a_placeholder(df: pl.DataFrame, keep: tuple[int, ...]) -> None:
    sub = df.filter(pl.col("h").is_in(keep))
    fitted = train(sub, propose_cuts(sub), CFG, {}, META)
    rates = fitted["baseline_a"]["rates"]
    for h in (72, 168):
        if h in keep:
            continue
        src = 24 if keep == (24,) else 72
        assert fitted["heads"][str(h)] == {"kind": "baseline_a"}
        assert str(h) not in fitted["baseline_b"]["heads"]
        assert fitted["card"]["placeholder_heads"][str(h)] == f"copy of {src} h baseline A (no resolved train rows)"
        for k, c in rates.items():
            if k.split("|")[0] == str(src):
                assert rates[str(h) + k[len(str(src)) :]] == c
    with pytest.raises(ValueError, match="head 24"):
        only72 = df.filter(pl.col("h") == 72)
        train(only72, propose_cuts(only72), CFG, {}, META)


def test_inner_holdout_purges_overlapping_windows(df: pl.DataFrame) -> None:
    tr = df.filter(pl.col("h") == 168)
    a, b = inner_holdout(tr, 0.2)
    assert a["y"].null_count() == 0 and b["y"].null_count() == 0
    assert (a["e"] <= b["pool_created_at"].min()).all()  # type: ignore[operator]
    assert not set(a["pool"]) & set(b["pool"])


def test_fallback_without_early_stopping(df: pl.DataFrame) -> None:
    cfg = dataclasses.replace(CFG, min_inner_train_rows=10**9)
    m = fit_main(df.filter(pl.col("h") == 24), cfg)
    assert not m.early_stopping and m.inner_holdout_logloss is None
    assert m.booster.num_trees() == m.best_iteration == CFG.fallback_trees == 100


def test_calibration_fold_needs_five_of_each_class(df: pl.DataFrame) -> None:
    d = df.filter(pl.col("h") == 24)
    cuts: Cuts = propose_cuts(d)
    from rugml.splits import fold

    tr, cal = fold(d, cuts, "train"), fold(d, cuts, "calibration")
    assert _trainable(tr, cal) is None
    dead = cal.filter(pl.col("y") == 1)
    few_dead = pl.concat([cal.filter(pl.col("y") != 1), dead.head(4)])
    assert few_dead.height >= 50
    assert "calibration fold too small" in str(_trainable(tr, few_dead))


def test_committed_p_and_ledger_location() -> None:
    assert committed_p(0.12345678) == 0.123457
    assert committed_p(0.9999) == 0.999 and committed_p(0.0) == 0.001
    assert ML.parent / "docs" / "decisions" / "data" / "validation-ledger.json" == DEFAULT_LEDGER
