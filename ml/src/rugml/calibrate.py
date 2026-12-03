"""Isotonic calibration (protocol P1 §5): fitted on the calibration fold only, exported as knots.

The reference evaluator `isotonic_eval` is the exact operation sequence of core `isotonic()` (model.ts): clip to the
end knots, else linear interpolation `y0 + (x − x0)·(y1 − y0)/(x1 − x0)` on the segment with x0 ≤ x < x1.
"""

import bisect
import itertools
import math
from typing import Literal, TypedDict

import numpy as np
import numpy.typing as npt
from sklearn.isotonic import IsotonicRegression


class Isotonic(TypedDict):
    kind: Literal["isotonic"]
    x: list[float]
    y: list[float]


class CalibrationError(ValueError):
    pass


def fit_isotonic(p: npt.NDArray[np.float64], y: npt.NDArray[np.int8]) -> Isotonic:
    if len(p) == 0:
        raise CalibrationError("empty calibration fold")
    iso = IsotonicRegression(y_min=0.0, y_max=1.0, increasing=True, out_of_bounds="clip")
    iso.fit(p, y.astype(np.float64))
    xs = [float(v) for v in iso.X_thresholds_]
    ys = [float(v) for v in iso.y_thresholds_]
    check_isotonic({"kind": "isotonic", "x": xs, "y": ys})
    return {"kind": "isotonic", "x": xs, "y": ys}


def check_isotonic(c: Isotonic) -> None:
    xs, ys = c["x"], c["y"]
    if len(xs) == 0 or len(xs) != len(ys):
        raise CalibrationError("isotonic knots: need 1+ knots and len(x) == len(y)")
    if any(not math.isfinite(v) for v in xs + ys):
        raise CalibrationError("isotonic knots must be finite")
    if any(b <= a for a, b in itertools.pairwise(xs)):
        raise CalibrationError("isotonic x must be strictly increasing")
    if any(b < a for a, b in itertools.pairwise(ys)) or ys[0] < 0 or ys[-1] > 1:
        raise CalibrationError("isotonic y must be non-decreasing in [0, 1]")


def isotonic_eval(c: Isotonic, x: float) -> float:
    xs, ys = c["x"], c["y"]
    n = len(xs)
    if x <= xs[0]:
        return ys[0]
    if x >= xs[n - 1]:
        return ys[n - 1]
    j = bisect.bisect_right(xs, x) - 1  # xs[j] <= x < xs[j + 1]
    x0, x1, y0, y1 = xs[j], xs[j + 1], ys[j], ys[j + 1]
    return y0 + (x - x0) * (y1 - y0) / (x1 - x0)


def sigmoid(z: float) -> float:
    """1 / (1 + exp(−z)), as core (exp overflow → +∞ → 0, like Math.exp)."""
    try:
        e = math.exp(-z)
    except OverflowError:
        return 0.0
    return 1.0 / (1.0 + e)
