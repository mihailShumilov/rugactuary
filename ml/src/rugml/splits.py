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


HOUR_S = 3600


def _meets(r: pl.DataFrame, min_rows: int, min_class: int) -> bool:
    n, d = r.height, int(r["y"].sum() or 0)
    return n >= min_rows and min(d, n - d) >= min_class


def _latest_cut(r: pl.DataFrame, min_validation_pools: int) -> tuple[int, int]:
    """(T_cut, T_end) in whole hours: T_end = the latest resolved window end; T_cut = the latest hour that leaves
    `min_validation_pools` pools in the validation fold (T_end if 0)."""
    t_end = int(r["e"].max()) // HOUR_S * HOUR_S  # type: ignore[arg-type]
    t_cut = t_end
    t_first = int(r["pool_created_at"].min())  # type: ignore[arg-type]
    while min_validation_pools > 0:
        v = r.filter((pl.col("pool_created_at") >= t_cut) & (pl.col("e") <= t_end))
        if v["pool"].n_unique() >= min_validation_pools:
            break
        t_cut -= HOUR_S
        if t_cut <= t_first:
            raise SplitError(f"no T_cut leaves {min_validation_pools} validation pools")
    return t_cut, t_end


def cuts_a4_latest(
    df: pl.DataFrame,
    head: int = 24,
    min_validation_pools: int = 0,
    mins: tuple[int, int, int, int] = (100, 10, 50, 5),
    rule_name: str = "a4-latest (ADR 010)",
) -> tuple[Cuts, dict[str, object]]:
    """Mechanical cut rule `a4-latest` (ADR 010), on resolved rows of `head` only, using fold class counts (never
    model scores):

    1. T_end = the latest window end e among resolved rows (whole hour).
    2. T_cut = T_end if `min_validation_pools` is 0; otherwise the latest whole hour such that the validation fold
       (pools created at or after T_cut, e ≤ T_end) holds at least that many pools.
    3. T_a = the latest whole hour < T_cut such that the train fold meets (min train rows, min per class) and the
       calibration fold meets (min calibration rows, min per class): ADR 004 A4.

    Returns the cuts and a record of the rule for the model card. Raises SplitError if no T_a qualifies."""
    r = df.filter((pl.col("h") == head) & pl.col("y").is_not_null())
    if r.is_empty():
        raise SplitError(f"no resolved {head} h rows")
    t_cut, t_end = _latest_cut(r, min_validation_pools)
    tr_rows, tr_cls, cal_rows, cal_cls = mins
    t_first = int(r["pool_created_at"].min())  # type: ignore[arg-type]
    t_a = t_cut - HOUR_S
    while t_a > t_first:
        c, e = pl.col("pool_created_at"), pl.col("e")
        tr = r.filter((c < t_a) & (e <= t_a))
        cal = r.filter((c >= t_a) & (c < t_cut) & (e <= t_cut))
        if _meets(tr, tr_rows, tr_cls) and _meets(cal, cal_rows, cal_cls):
            cuts = Cuts(T_a=t_a, T_cut=t_cut, T_end=t_end)
            return cuts, {
                "rule": rule_name,
                "head": head,
                "min_validation_pools": min_validation_pools,
                "a4_minimums": {
                    "train": tr_rows,
                    "train_per_class": tr_cls,
                    "calibration": cal_rows,
                    "calibration_per_class": cal_cls,
                },
                "text": "T_end = latest resolved window end (whole hour); T_cut = T_end, or the latest whole hour "
                "leaving min_validation_pools validation pools; T_a = the latest whole hour < T_cut whose train and "
                "calibration folds of this head meet the ADR 004 A4 minimums. Uses fold class counts only.",
            }
        t_a -= HOUR_S
    raise SplitError(f"no T_a meets the minimums of {rule_name}: {mins}")


CAL20_MINS = (100, 10, 50, 20)


def cuts_cal20_latest(
    df: pl.DataFrame, head: int = 24, min_validation_pools: int = 100
) -> tuple[Cuts, dict[str, object]]:
    """Cut rule `cal20-latest` (ADR 011): `a4-latest` with the calibration fold raised to ≥ 20 deaths and ≥ 20
    survivals (the §7 per-class minimum), so isotonic calibration is not fitted on a handful of survivors. Train fold
    minimums stay at A4 (≥ 100 rows, ≥ 10 per class); ≥ 100 validation pools by default (§6 evaluable). Uses fold
    class counts only, never model scores."""
    cuts, rule = cuts_a4_latest(
        df, head=head, min_validation_pools=min_validation_pools, mins=CAL20_MINS, rule_name="cal20-latest (ADR 011)"
    )
    rule["text"] = (
        "T_end = latest resolved window end (whole hour); T_cut = the latest whole hour leaving min_validation_pools "
        "validation pools; T_a = the latest whole hour < T_cut whose train fold has >= 100 rows with >= 10 per class "
        "and whose calibration fold has >= 50 rows with >= 20 per class. Uses fold class counts only."
    )
    return cuts, rule


CAL20PCT_RULE = "cal20pct (ADR 012)"
CAL_POOL_PERCENT = 20


def cuts_cal20pct(df: pl.DataFrame, head: int = 24, min_validation_pools: int = 100) -> tuple[Cuts, dict[str, object]]:
    """Cut rule `cal20pct` (ADR 012): the calibration fold holds at least 20% of the pools of the train and
    calibration folds together (protocol §6: "about 20% of the pools before T_cut"), so it grows with the data.
    `cal20-latest` stays near 20 survivals however much data there is. Its minimums are kept: train ≥ 100 rows with
    ≥ 10 per class, calibration ≥ 50 rows with ≥ 20 per class, ≥ 100 validation pools. Uses fold counts only, never
    model scores."""
    r = df.filter((pl.col("h") == head) & pl.col("y").is_not_null())
    if r.is_empty():
        raise SplitError(f"no resolved {head} h rows")
    t_cut, t_end = _latest_cut(r, min_validation_pools)
    tr_rows, tr_cls, cal_rows, cal_cls = CAL20_MINS
    t_first = int(r["pool_created_at"].min())  # type: ignore[arg-type]
    t_a = t_cut - HOUR_S
    while t_a > t_first:
        cuts = Cuts(T_a=t_a, T_cut=t_cut, T_end=t_end)
        tr, cal = fold(r, cuts, "train"), fold(r, cuts, "calibration")
        n_tr, n_cal = tr["pool"].n_unique(), cal["pool"].n_unique()
        share_ok = 100 * n_cal >= CAL_POOL_PERCENT * (n_tr + n_cal)  # integers: no float threshold
        if share_ok and _meets(tr, tr_rows, tr_cls) and _meets(cal, cal_rows, cal_cls):
            return cuts, {
                "rule": CAL20PCT_RULE,
                "head": head,
                "min_validation_pools": min_validation_pools,
                "calibration_pool_percent": CAL_POOL_PERCENT,
                "fold_pools": {"train": n_tr, "calibration": n_cal},
                "minimums": {
                    "train": tr_rows,
                    "train_per_class": tr_cls,
                    "calibration": cal_rows,
                    "calibration_per_class": cal_cls,
                },
                "text": "T_end = latest resolved window end (whole hour); T_cut = the latest whole hour leaving "
                "min_validation_pools validation pools; T_a = the latest whole hour < T_cut whose calibration fold "
                "holds >= 20% of the pools of the train and calibration folds together and has >= 50 rows with >= 20 "
                "per class, and whose train fold has >= 100 rows with >= 10 per class. Uses fold counts only.",
            }
        t_a -= HOUR_S
    raise SplitError(f"no T_a meets {CAL20PCT_RULE}")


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
