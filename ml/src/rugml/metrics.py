"""Metrics (protocol P1 §7): Brier (primary), log loss, ROC-AUC, ECE with 10 equal-mass bins, reliability, and the
pool bootstrap (1,000 resamples, seed 20261203, all rows of a pool together, paired comparisons)."""

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any

import numpy as np
import numpy.typing as npt

from rugml import SEED

F = npt.NDArray[np.float64]
LOGLOSS_EPS = 1e-6
N_BINS = 10
N_BOOT = 1000
MIN_ROWS, MIN_POOLS, MIN_EVENTS, MIN_NON_EVENTS = 200, 100, 20, 20


def brier(p: F, y: F) -> float:
    return float(np.mean((p - y) ** 2)) if len(p) else float("nan")


def log_loss(p: F, y: F) -> float:
    if not len(p):
        return float("nan")
    q = np.clip(p, LOGLOSS_EPS, 1 - LOGLOSS_EPS)
    return float(-np.mean(y * np.log(q) + (1 - y) * np.log(1 - q)))


def _avg_ranks(v: F) -> F:
    order = np.argsort(v, kind="mergesort")
    sv = v[order]
    ranks = np.empty(len(v), dtype=np.float64)
    i = 0
    while i < len(v):
        j = i
        while j + 1 < len(v) and sv[j + 1] == sv[i]:
            j += 1
        ranks[order[i : j + 1]] = (i + j) / 2 + 1
        i = j + 1
    return ranks


def auc(p: F, y: F) -> float:
    """Mann–Whitney AUC, ties count 0.5; NaN without events or non-events."""
    pos, neg = int(np.sum(y == 1)), int(np.sum(y == 0))
    if pos == 0 or neg == 0:
        return float("nan")
    r = _avg_ranks(p)
    return float((np.sum(r[y == 1]) - pos * (pos + 1) / 2) / (pos * neg))


@dataclass(frozen=True)
class Bin:
    n: int
    mean_p: float
    mean_y: float


def equal_mass_bins(p: F, y: F, ids: Sequence[str], n_bins: int = N_BINS) -> list[Bin]:
    """Rows sorted by p, ties by prediction id, split into `n_bins` contiguous groups whose sizes differ ≤ 1
    (the first n mod n_bins groups get one extra row)."""
    order = sorted(range(len(p)), key=lambda i: (p[i], ids[i]))
    groups = np.array_split(np.array(order, dtype=np.int64), min(n_bins, len(order)) or 1)
    return [Bin(len(g), float(np.mean(p[g])), float(np.mean(y[g]))) for g in groups if len(g)]


def ece(p: F, y: F, ids: Sequence[str]) -> float:
    if not len(p):
        return float("nan")
    n = len(p)
    return float(sum(b.n / n * abs(b.mean_p - b.mean_y) for b in equal_mass_bins(p, y, ids)))


def point_metrics(p: F, y: F, ids: Sequence[str]) -> dict[str, float]:
    return {"brier": brier(p, y), "log_loss": log_loss(p, y), "auc": auc(p, y), "ece": ece(p, y, ids)}


def sample_check(y: F, pools: Sequence[str]) -> dict[str, Any]:
    n, ev = len(y), int(np.sum(y == 1))
    n_pools = len(set(pools))
    ok = n >= MIN_ROWS and n_pools >= MIN_POOLS and ev >= MIN_EVENTS and n - ev >= MIN_NON_EVENTS
    return {"rows": n, "pools": n_pools, "events": ev, "non_events": n - ev, "sufficient": ok}


def pool_bootstrap(
    pools: Sequence[str],
    stat: Callable[[npt.NDArray[np.int64]], float],
    n_boot: int = N_BOOT,
    seed: int = SEED,
) -> dict[str, float]:
    """Percentile 95% CI of `stat(row_indices)`; each replicate resamples pools with replacement and takes all rows
    of each drawn pool. Paired comparisons pass a stat that scores both models on the same indices."""
    uniq = sorted(set(pools))
    by_pool: dict[str, list[int]] = {}
    for i, pl_ in enumerate(pools):
        by_pool.setdefault(pl_, []).append(i)
    idx_lists = [np.array(by_pool[u], dtype=np.int64) for u in uniq]
    rng = np.random.default_rng(seed)
    vals = np.empty(n_boot, dtype=np.float64)
    for b in range(n_boot):
        draw = rng.integers(0, len(uniq), size=len(uniq))
        vals[b] = stat(np.concatenate([idx_lists[k] for k in draw]))
    lo, hi = np.nanpercentile(vals, [2.5, 97.5])
    return {"lo": float(lo), "hi": float(hi)}
