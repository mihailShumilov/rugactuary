"""`rugml losses`: LGD, LGD_p90 and survivor loss for `rugml export --loss` (BUILD_SPEC §7.8 sizing inputs).

Rows: resolved TRAIN-fold rows of one head, so no validation row is used. Losses come from the same head whose p
feeds EL (rule S1, ADR 004): default 72 h; if the 72 h head is a placeholder in fitted.json or has no dead and alive
train rows with a loss, the 24 h head is used. The head used is `card.head`; export writes it as `loss_head`.
- LGD = mean loss_frac of dead rows; LGD_p90 = 90th percentile (numpy "linear") of the same dead rows.
- A `delisted` death counts as total loss: loss_frac = 1 (ADR 004), whatever the row's loss_frac.
- Survivor loss = mean loss_frac of alive rows. Rows with a null loss_frac (other than delisted) are left out.
- Per cohort `${dex}|${quote}` when it has ≥ 30 such rows, else the pooled value (`default`). Rounded to 6 dp.
"""

import argparse
import json
from pathlib import Path
from typing import Any

import numpy as np
import polars as pl

from rugml.dataset import load_rows
from rugml.splits import Cuts, fold

MIN_COHORT_ROWS = 30
P90 = 0.9


class LossError(ValueError):
    pass


def _table(df: pl.DataFrame, stat: str) -> dict[str, Any]:
    def value(v: np.ndarray[Any, np.dtype[np.float64]]) -> float:
        x = float(np.mean(v)) if stat == "mean" else float(np.quantile(v, P90, method="linear"))
        return round(min(1.0, max(0.0, x)), 6)

    by: dict[str, float] = {}
    for key, g in sorted(df.group_by("cohort"), key=lambda kv: str(kv[0][0])):
        if g.height >= MIN_COHORT_ROWS:
            by[str(key[0])] = value(g["loss"].to_numpy())
    return {"by_cohort": by, "default": value(df["loss"].to_numpy())}


def _lgd_vs_survivor(dead: pl.DataFrame, alive: pl.DataFrame) -> dict[str, Any]:
    """Per cohort (rows in both sets) and pooled: raw (unrounded, any n) mean LGD vs survivor loss, and whether
    LGD < survivor loss — a sign the loss data or cohort is off (dying should cost more than surviving)."""
    d = dict(dead.group_by("cohort").agg(pl.col("loss").mean()).iter_rows())
    a = dict(alive.group_by("cohort").agg(pl.col("loss").mean()).iter_rows())
    out: dict[str, Any] = {}
    for c in sorted(set(d) & set(a)):
        out[str(c)] = {
            "lgd_raw": round(float(d[c]), 6),
            "survivor_loss_raw": round(float(a[c]), 6),
            "lgd_below": bool(d[c] < a[c]),
        }
    ld, la = float(dead["loss"].mean()), float(alive["loss"].mean())  # type: ignore[arg-type]
    out["default"] = {"lgd_raw": round(ld, 6), "survivor_loss_raw": round(la, 6), "lgd_below": ld < la}
    return out


def estimate_for_model(df: pl.DataFrame, fitted: dict[str, Any], head: int = 72) -> dict[str, Any]:
    """Rule S1: losses from `head` unless it is a placeholder or lacks dead + alive rows; then from 24 h."""
    s = fitted["splits"]
    cuts = Cuts(s["T_a"], s["T_cut"], s["T_end"])
    reason: str | None = None
    if head != 24:
        if str(head) in fitted.get("card", {}).get("placeholder_heads", {}):
            reason = f"{head} h head is a placeholder"
        else:
            try:
                return estimate_losses(df, cuts, head)
            except LossError as exc:
                reason = str(exc)
    out = estimate_losses(df, cuts, 24)
    if reason is not None:
        out["card"] = {**out["card"], "requested_head": head, "fallback_reason": reason}
    return out


def estimate_losses(df: pl.DataFrame, cuts: Cuts, head: int) -> dict[str, Any]:
    tr = fold(df.filter(pl.col("h") == head), cuts, "train").with_columns(
        (pl.col("dex") + "|" + pl.col("quote")).alias("cohort")
    )
    delisted = (pl.col("status") == "dead") & (pl.col("death_reason") == "delisted")
    dead = (
        tr.filter(pl.col("status") == "dead")
        .with_columns(pl.when(delisted).then(1.0).otherwise(pl.col("loss_frac")).alias("loss"))
        .filter(pl.col("loss").is_not_null())
    )
    alive = tr.filter((pl.col("status") == "alive") & pl.col("loss_frac").is_not_null()).with_columns(
        pl.col("loss_frac").alias("loss")
    )
    if dead.height == 0 or alive.height == 0:
        raise LossError(
            f"head {head}: need dead and alive train-fold rows with a loss (dead {dead.height}, "
            f"alive {alive.height}); choose another --head"
        )
    return {
        "lgd": _table(dead, "mean"),
        "lgd_p90": _table(dead, "p90"),
        "survivor_loss": _table(alive, "mean"),
        "card": {
            "head": head,
            "lgd_below_survivor_loss": _lgd_vs_survivor(dead, alive),
            "fold": "train",
            "dead_rows": dead.height,
            "dead_delisted_as_total_loss": dead.filter(delisted).height,
            "alive_rows": alive.height,
            "min_cohort_rows": MIN_COHORT_ROWS,
            "p90_method": "numpy quantile, linear",
            "rule": "delisted deaths count as loss_frac = 1 (ADR 004)",
        },
    }


def add_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--data", type=Path, required=True)
    p.add_argument("--fitted", type=Path, required=True, help="fitted.json (its splits select the train fold)")
    p.add_argument("--head", type=int, choices=[24, 72, 168], default=72, help="falls back to 24 (rule S1)")
    p.add_argument("--note", default="")
    p.add_argument("--out", type=Path, required=True)


def run(args: argparse.Namespace) -> int:
    out = estimate_for_model(load_rows(args.data), json.loads(args.fitted.read_text()), args.head)
    if args.note:
        out["note"] = args.note
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(out, allow_nan=False, indent=1) + "\n")
    print(json.dumps({"out": str(args.out), **out["card"]}))
    return 0
