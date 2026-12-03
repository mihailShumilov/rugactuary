"""Baseline A (protocol P1 §5–§6): death frequency on the train fold per (head × DEX × offset bucket).

Cells `${h}|${dex}|${offset_h}`, `${h}|${dex}`, `${h}`, each `{p, n}` (p rounded to 6 dp, as M0). Lookup falls back
from a cell with n < 30 to (head × DEX), then to the head cell, which is used as is (and flagged when n < 30) —
the same rule as core `rateFor`.
"""

from typing import TypedDict

import polars as pl

MIN_CELL_ROWS = 30


class Cell(TypedDict):
    p: float
    n: int


def fit_rates(train: pl.DataFrame) -> dict[str, Cell]:
    """Rates over resolved train-fold rows of every head present."""
    r = train.filter(pl.col("y").is_not_null())
    acc: dict[str, list[int]] = {}
    for h, dex, off, y in r.select("h", "dex", "offset_h", "y").iter_rows():
        for key in (f"{h}|{dex}|{off}", f"{h}|{dex}", f"{h}"):
            a = acc.setdefault(key, [0, 0])
            a[0] += 1
            a[1] += int(y)
    return {k: Cell(p=round(d / n, 6), n=n) for k, (n, d) in sorted(acc.items())}


def copy_head(rates: dict[str, Cell], src: int, dst: int) -> dict[str, Cell]:
    """Cells of head `src` relabelled as head `dst` (`24|dex|1` → `72|dex|1`), as M0's placeholder heads."""
    out: dict[str, Cell] = {}
    for k, c in rates.items():
        head, sep, rest = k.partition("|")
        if head == str(src):
            out[f"{dst}{sep}{rest}"] = Cell(p=c["p"], n=c["n"])
    return out


def small_head_cells(rates: dict[str, Cell], heads: tuple[int, ...]) -> list[int]:
    return [h for h in heads if rates.get(str(h), Cell(p=0.0, n=0))["n"] < MIN_CELL_ROWS]


def rate_for(rates: dict[str, Cell], h: int, dex: str, offset_h: int) -> tuple[float, str]:
    for key in (f"{h}|{dex}|{offset_h}", f"{h}|{dex}"):
        c = rates.get(key)
        if c is not None and c["n"] >= MIN_CELL_ROWS:
            return c["p"], key
    head = rates.get(f"{h}")
    if head is None:
        raise KeyError(f"no rate for head {h}")
    return head["p"], f"{h}"
