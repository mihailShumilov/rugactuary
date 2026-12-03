"""Folds (protocol P1 §6) and the inner early-stopping hold-out (§5).

Folds are per pool by `pool_created_at`, with cut times T_a < T_cut ≤ T_end (stored in model.json):
- train: pools created before T_a, rows with e ≤ T_a;
- calibration: pools created in [T_a, T_cut), rows with e ≤ T_cut;
- validation: pools created at or after T_cut, rows with e ≤ T_end.
Rows outside these windows are in no fold.
"""

from dataclasses import dataclass
from typing import Literal

import numpy as np
import polars as pl

Fold = Literal["train", "calibration", "validation"]


class SplitError(ValueError):
    pass


@dataclass(frozen=True)
class Cuts:
    T_a: int
    T_cut: int
    T_end: int

    def __post_init__(self) -> None:
        if not self.T_a < self.T_cut <= self.T_end:
            raise SplitError(f"need T_a < T_cut <= T_end, got {self.T_a}, {self.T_cut}, {self.T_end}")

    def as_json(self) -> dict[str, int]:
        return {"T_a": self.T_a, "T_cut": self.T_cut, "T_end": self.T_end}


def assign_folds(df: pl.DataFrame, cuts: Cuts) -> pl.DataFrame:
    """Adds a `fold` column (null = in no fold)."""
    c, e = pl.col("pool_created_at"), pl.col("e")
    return df.with_columns(
        pl.when((c < cuts.T_a) & (e <= cuts.T_a))
        .then(pl.lit("train"))
        .when((c >= cuts.T_a) & (c < cuts.T_cut) & (e <= cuts.T_cut))
        .then(pl.lit("calibration"))
        .when((c >= cuts.T_cut) & (e <= cuts.T_end))
        .then(pl.lit("validation"))
        .otherwise(None)
        .alias("fold")
    )


def fold(df: pl.DataFrame, cuts: Cuts, name: Fold) -> pl.DataFrame:
    return assign_folds(df, cuts).filter(pl.col("fold") == name).drop("fold")


def propose_cuts(df: pl.DataFrame, validation_frac: float = 0.3, calibration_frac: float = 0.2) -> Cuts:
    """Cut times from pool creation quantiles: T_cut leaves `validation_frac` of the pools after it, T_a leaves
    `calibration_frac` of the pools before T_cut in [T_a, T_cut), T_end = latest window end. A helper only: the
    cuts are a pre-registered choice and must be fixed (and written in model.json) before validation is scored."""
    created = np.sort(df.unique("pool")["pool_created_at"].to_numpy())
    if len(created) < 10:
        raise SplitError("too few pools to propose cuts")
    i_cut = int(np.floor(len(created) * (1 - validation_frac)))
    i_a = int(np.floor(i_cut * (1 - calibration_frac)))
    t_cut, t_a = int(created[i_cut]), int(created[i_a])
    t_end = int(df["e"].max())  # type: ignore[arg-type]
    return Cuts(T_a=t_a, T_cut=t_cut, T_end=max(t_end, t_cut))


def inner_holdout(train: pl.DataFrame, frac: float = 0.2) -> tuple[pl.DataFrame, pl.DataFrame]:
    """Pool-grouped, time-ordered inner split of the TRAIN fold (protocol §5), on resolved rows only: the
    latest-created `frac` of its pools are the early-stopping hold-out. Inner-train rows are purged to
    e ≤ min(pool_created_at of the hold-out pools), so no inner-train label window overlaps a hold-out pool's life
    (the §6 rule applied inside the train fold). Returns (inner_train, inner_holdout)."""
    r = train.filter(pl.col("y").is_not_null())
    pools = r.unique("pool").sort(["pool_created_at", "pool"])["pool"].to_list()
    if len(pools) < 5:
        raise SplitError("too few train pools for an inner hold-out")
    k = max(1, round(len(pools) * frac))
    held = pools[-k:]
    mask = pl.col("pool").is_in(held)
    ho = r.filter(mask)
    t_inner = int(ho["pool_created_at"].min())  # type: ignore[arg-type]
    return r.filter(~mask & (pl.col("e") <= t_inner)), ho
