"""`rugml train`: folds (§6) → baseline A rates, baseline B (logistic + isotonic), Main (LightGBM + isotonic) per
head → `fitted.json` (everything model.json needs except losses, id and hash; see export.py).

A head is trained only if its train fold has ≥ 100 resolved rows with ≥ 10 deaths and ≥ 10 survivals and its
calibration fold has ≥ 50 resolved rows; otherwise its Main head is `{"kind": "baseline_a"}` (p = baseline A) and
it has no baseline B. The reason is written in the card.
"""

import argparse
import hashlib
import json
from importlib.metadata import version
from pathlib import Path
from typing import Any

import numpy as np
import polars as pl

from rugml import FEATURE_VERSION, LABEL_VERSION, SEED
from rugml.baseline_a import fit_rates, small_head_cells
from rugml.calibrate import fit_isotonic, sigmoid
from rugml.dataset import F1_FEATURES, HEADS_H, load_rows, xy
from rugml.lgbm import MainConfig, booster_raw, fit_main, lgbm_raw, load_config, trim_dump
from rugml.logistic import fit_logistic, logistic_raw, logistic_raw_sklearn
from rugml.splits import Cuts, fold, propose_cuts

MIN_TRAIN_ROWS, MIN_TRAIN_CLASS, MIN_CAL_ROWS = 100, 10, 50
CONFIG_DIR = Path(__file__).resolve().parents[2] / "config"


class ParityError(RuntimeError):
    pass


def _resolved(df: pl.DataFrame) -> pl.DataFrame:
    return df.filter(pl.col("y").is_not_null())


def _counts(df: pl.DataFrame) -> dict[str, int]:
    r = _resolved(df)
    return {"rows": r.height, "pools": r["pool"].n_unique(), "deaths": int(r["y"].sum() or 0)}


def _trainable(tr: pl.DataFrame, cal: pl.DataFrame) -> str | None:
    t = _counts(tr)
    if t["rows"] < MIN_TRAIN_ROWS or min(t["deaths"], t["rows"] - t["deaths"]) < MIN_TRAIN_CLASS:
        return f"train fold too small ({t})"
    if _resolved(cal).height < MIN_CAL_ROWS:
        return f"calibration fold too small ({_counts(cal)})"
    return None


def fit_head(
    df_h: pl.DataFrame, cuts: Cuts, cfg: MainConfig
) -> tuple[dict[str, Any], dict[str, Any] | None, dict[str, Any]]:
    """Returns (main head, baseline B head or None, card entry)."""
    tr, cal = fold(df_h, cuts, "train"), fold(df_h, cuts, "calibration")
    card: dict[str, Any] = {"train": _counts(tr), "calibration": _counts(cal)}
    reason = _trainable(tr, cal)
    if reason is not None:
        card["status"] = f"baseline_a ({reason})"
        return {"kind": "baseline_a"}, None, card

    a, c = xy(tr), xy(cal)
    # Baseline B.
    params = fit_logistic(a.x, a.y, cfg.baseline_b_c)
    b_raw = np.array([logistic_raw(params, list(r)) for r in a.x])
    if np.max(np.abs(b_raw - logistic_raw_sklearn(params, a.x))) > 1e-9:
        raise ParityError("baseline B reference logit differs from the vectorized logit")
    b_cal = fit_isotonic(np.array([sigmoid(logistic_raw(params, list(r))) for r in c.x]), c.y)

    # Main.
    m = fit_main(tr, cfg)
    dump = trim_dump(m.booster)
    both = np.vstack([a.x, c.x])
    ref = np.array([lgbm_raw(dump, list(r)) for r in both])
    diff = float(np.max(np.abs(ref - booster_raw(m.booster, both))))
    if diff > 1e-12:
        raise ParityError(f"trimmed dump evaluator differs from LightGBM by {diff}")
    main_cal = fit_isotonic(np.array([sigmoid(lgbm_raw(dump, list(r))) for r in c.x]), c.y)

    card["status"] = "trained"
    card["main"] = {
        "trees": len(dump["tree_info"]),
        "best_iteration": m.best_iteration,
        "inner_train_rows": m.inner_train_rows,
        "inner_holdout_rows": m.inner_holdout_rows,
        "inner_holdout_logloss": round(m.inner_holdout_logloss, 6),
        "reference_vs_lightgbm_max_abs_diff": diff,
        "calibration_knots": len(main_cal["x"]),
    }
    card["baseline_b"] = {
        "missing_indicators": [F1_FEATURES[j] for j in params["missing"]],
        "calibration_knots": len(b_cal["x"]),
    }
    main = {"kind": "lightgbm", "lightgbm": dump, "calibration": main_cal}
    return main, {"logistic": params, "calibration": b_cal}, card


def train(
    df: pl.DataFrame, cuts: Cuts, cfg: MainConfig, monotone_rationale: dict[str, str], data_meta: dict[str, Any]
) -> dict[str, Any]:
    rates = fit_rates(fold(df, cuts, "train"))
    heads: dict[str, Any] = {}
    b_heads: dict[str, Any] = {}
    head_cards: dict[str, Any] = {}
    for h in HEADS_H:
        main, b, card = fit_head(df.filter(pl.col("h") == h), cuts, cfg)
        heads[str(h)] = main
        if b is not None:
            b_heads[str(h)] = b
        head_cards[str(h)] = card
    small = small_head_cells(rates, HEADS_H)
    missing_heads = [h for h in HEADS_H if str(h) not in rates]
    if missing_heads:
        raise ValueError(f"no train-fold rows for heads {missing_heads}: baseline A cannot be built")
    return {
        "feature_version": FEATURE_VERSION,
        "label_version": LABEL_VERSION,
        "features": list(F1_FEATURES),
        "splits": cuts.as_json(),
        "heads": heads,
        "baseline_a": {"rates": dict(rates)},
        "baseline_b": {"heads": b_heads},
        **({"allow_small_head_cells": True} if small else {}),
        "card": {
            "data": data_meta,
            "splits": {**cuts.as_json(), "rule": "protocol P1 §6"},
            "heads": head_cards,
            "baseline_a_small_head_cells": small,
            "main_config": {
                "max_trees": cfg.max_trees,
                "early_stopping_rounds": cfg.early_stopping_rounds,
                "inner_holdout_frac": cfg.inner_holdout_frac,
                "refit_on_full_train": cfg.refit_on_full_train,
                "params": cfg.params,
            },
            "monotone_constraints": cfg.monotone,
            "monotone_rationale": monotone_rationale,
            "baseline_b_C": cfg.baseline_b_c,
            "head_min_rows": {"train": MIN_TRAIN_ROWS, "train_per_class": MIN_TRAIN_CLASS, "calibration": MIN_CAL_ROWS},
            "seed": SEED,
            "libraries": {k: version(k) for k in ("lightgbm", "scikit-learn", "numpy", "polars")},
        },
    }


def add_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--data", type=Path, required=True, help="rows JSONL (rug-actuary-rows/v1)")
    p.add_argument("--out", type=Path, required=True, help="fitted.json path")
    p.add_argument("--cuts", type=Path, help="JSON {T_a, T_cut, T_end}; default: propose from pool quantiles")
    p.add_argument("--config", type=Path, default=CONFIG_DIR / "main-f1.json")
    p.add_argument("--monotone", type=Path, default=CONFIG_DIR / "monotone-f1.json")
    p.add_argument("--synthetic", action="store_true", help="mark the card as synthetic data")


def run(args: argparse.Namespace) -> int:
    df = load_rows(args.data)
    if args.cuts:
        cj = json.loads(args.cuts.read_text())
        cuts = Cuts(int(cj["T_a"]), int(cj["T_cut"]), int(cj["T_end"]))
    else:
        cuts = propose_cuts(df)
    cfg = load_config(args.config, args.monotone)
    rationale = json.loads(args.monotone.read_text())["rationale"]
    meta = {
        "file": args.data.name,
        "sha256": hashlib.sha256(args.data.read_bytes()).hexdigest(),
        "rows": df.height,
        "synthetic": bool(args.synthetic),
    }
    fitted = train(df, cuts, cfg, rationale, meta)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(fitted, allow_nan=False) + "\n")
    print(
        json.dumps(
            {
                "out": str(args.out),
                "splits": cuts.as_json(),
                "heads": {h: c["status"] for h, c in fitted["card"]["heads"].items()},
            }
        )
    )
    return 0
