"""Baseline B (protocol P1 §5): logistic regression on standardized F1 features, NaN → train-fold median plus a
missing indicator, L2; isotonic-calibrated on the calibration fold (calibrate.py).

Missing indicators are added for the features that have at least one NaN in the train fold. `logistic_raw` is the
exact operation sequence of core `logisticRaw()` (model.ts).
"""

import math
from typing import TypedDict

import numpy as np
import numpy.typing as npt
from sklearn.linear_model import LogisticRegression

from rugml import SEED


class LogisticParams(TypedDict):
    median: list[float]
    mean: list[float]
    scale: list[float]
    coef: list[float]
    missing: list[int]
    missing_coef: list[float]
    intercept: float


def _design(
    x: npt.NDArray[np.float64],
    median: npt.NDArray[np.float64],
    mean: npt.NDArray[np.float64],
    scale: npt.NDArray[np.float64],
    missing: list[int],
) -> npt.NDArray[np.float64]:
    nan = np.isnan(x)
    v = np.where(nan, median, x)
    z = (v - mean) / scale
    ind = nan[:, missing].astype(np.float64)
    return np.hstack([z, ind])


def fit_logistic(x: npt.NDArray[np.float64], y: npt.NDArray[np.int8], c: float = 1.0) -> LogisticParams:
    if len(np.unique(y)) < 2:
        raise ValueError("baseline B needs both classes in the train fold")
    nan = np.isnan(x)
    with np.errstate(all="ignore"):
        median = np.nanmedian(np.where(nan.all(axis=0), 0.0, x), axis=0)
    median = np.where(np.isnan(median), 0.0, median)
    v = np.where(nan, median, x)
    mean = v.mean(axis=0)
    std = v.std(axis=0)
    scale = np.where(std > 1e-12, std, 1.0)
    missing = [int(j) for j in np.flatnonzero(nan.any(axis=0))]
    clf = LogisticRegression(C=c, max_iter=5000, tol=1e-10, random_state=SEED)
    clf.fit(_design(x, median, mean, scale, missing), y)
    coef = [float(v) for v in clf.coef_[0]]
    k = x.shape[1]
    return LogisticParams(
        median=[float(v) for v in median],
        mean=[float(v) for v in mean],
        scale=[float(v) for v in scale],
        coef=coef[:k],
        missing=missing,
        missing_coef=coef[k:],
        intercept=float(clf.intercept_[0]),
    )


def logistic_raw(p: LogisticParams, x: list[float]) -> float:
    """Logit, summed in the same order as core: intercept, then features, then missing indicators."""
    z = p["intercept"]
    for j, xj in enumerate(x):
        v = p["median"][j] if math.isnan(xj) else xj
        z += p["coef"][j] * ((v - p["mean"][j]) / p["scale"][j])
    for k, j in enumerate(p["missing"]):
        z += p["missing_coef"][k] * (1.0 if math.isnan(x[j]) else 0.0)
    return z


def logistic_raw_sklearn(p: LogisticParams, x: npt.NDArray[np.float64]) -> npt.NDArray[np.float64]:
    """Vectorized logit (BLAS order); cross-check for logistic_raw."""
    d = _design(x, np.array(p["median"]), np.array(p["mean"]), np.array(p["scale"]), p["missing"])
    w = np.array(p["coef"] + p["missing_coef"])
    out: npt.NDArray[np.float64] = d @ w + p["intercept"]
    return out
