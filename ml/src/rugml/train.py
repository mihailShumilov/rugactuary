"""`rugml train`: folds (§6) → baseline A rates, baseline B (logistic + isotonic), Main (LightGBM + isotonic) per
head → `fitted.json` (everything model.json needs except losses, id and hash; see export.py).

A head is trained only if its train fold has ≥ 100 resolved rows with ≥ 10 deaths and ≥ 10 survivals and its
calibration fold has ≥ 50 resolved rows; otherwise its Main head is `{"kind": "baseline_a"}` (p = baseline A) and
it has no baseline B. The reason is written in the card.
"""

import argparse
import hashlib
import itertools
import json
from datetime import UTC, datetime
from importlib.metadata import version
from pathlib import Path
from typing import Any

import numpy as np
import polars as pl

from rugml import FEATURE_VERSION, LABEL_VERSION, SEED
from rugml.baseline_a import copy_head, fit_rates, small_head_cells
from rugml.calibrate import fit_isotonic, sigmoid
from rugml.dataset import F1_FEATURES, HEADS_H, load_rows, xy
from rugml.gates import ANALYSIS_AT
from rugml.lgbm import MainConfig, booster_raw, fit_main, lgbm_raw, load_config, trim_dump
from rugml.logistic import fit_logistic, logistic_raw, logistic_raw_sklearn
from rugml.splits import Cuts, cuts_a4_latest, cuts_cal20_latest, cuts_cal20pct, fold, propose_cuts

MIN_TRAIN_ROWS, MIN_TRAIN_CLASS, MIN_CAL_ROWS, MIN_CAL_CLASS = 100, 10, 50, 5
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
    c = _counts(cal)
    if c["rows"] < MIN_CAL_ROWS or min(c["deaths"], c["rows"] - c["deaths"]) < MIN_CAL_CLASS:
        return f"calibration fold too small ({c})"
    return None


def fit_head(
    df_h: pl.DataFrame, cuts: Cuts, cfg: MainConfig, attempt: bool = True
) -> tuple[dict[str, Any], dict[str, Any] | None, dict[str, Any]]:
    """Returns (main head, baseline B head or None, card entry). `attempt=False` keeps the head `baseline_a`
    without fitting (a pre-declared exclusion, e.g. no trained 72 h head before the analysis time, ADR 010/011)."""
    tr, cal = fold(df_h, cuts, "train"), fold(df_h, cuts, "calibration")
    card: dict[str, Any] = {"train": _counts(tr), "calibration": _counts(cal)}
    reason = _trainable(tr, cal) if attempt else "not attempted: pre-declared exclusion (--train-heads)"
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
        "early_stopping": m.early_stopping,
        "inner_holdout_logloss": None if m.inner_holdout_logloss is None else round(m.inner_holdout_logloss, 6),
        **(
            {}
            if m.early_stopping
            else {
                "note": f"no early stopping: {m.inner_train_rows} inner-train rows after the purge "
                f"< {cfg.min_inner_train_rows}; pre-declared {cfg.fallback_trees} trees on the whole train fold"
            }
        ),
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
    df: pl.DataFrame,
    cuts: Cuts,
    cfg: MainConfig,
    monotone_rationale: dict[str, str],
    data_meta: dict[str, Any],
    train_heads: frozenset[int] | None = None,
) -> dict[str, Any]:
    rates = fit_rates(fold(df, cuts, "train"))
    heads: dict[str, Any] = {}
    b_heads: dict[str, Any] = {}
    head_cards: dict[str, Any] = {}
    for h in HEADS_H:
        attempt = train_heads is None or h in train_heads
        main, b, card = fit_head(df.filter(pl.col("h") == h), cuts, cfg, attempt=attempt)
        heads[str(h)] = main
        if b is not None:
            b_heads[str(h)] = b
        head_cards[str(h)] = card
    # A head without resolved train-fold rows (e.g. 72 h / 168 h in the first days) gets a placeholder: the next
    # shorter head's baseline A table, relabelled (24 -> 72 -> 168), and p = baseline A (ADR 004).
    if str(HEADS_H[0]) not in rates:
        raise ValueError(f"no train-fold rows for head {HEADS_H[0]}: baseline A cannot be built")
    placeholders: dict[str, str] = {}
    origin = {h: h for h in HEADS_H}
    for prev, h in itertools.pairwise(HEADS_H):
        if str(h) not in rates:
            rates = {**rates, **copy_head(rates, prev, h)}
            origin[h] = origin[prev]  # 168 copies 72, which may itself be a copy of 24
            heads[str(h)] = {"kind": "baseline_a"}
            b_heads.pop(str(h), None)
            placeholders[str(h)] = f"copy of {origin[h]} h baseline A (no resolved train rows)"
            head_cards[str(h)]["status"] = f"baseline_a ({placeholders[str(h)]})"
    small = small_head_cells(rates, HEADS_H)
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
            **({"placeholder_heads": placeholders} if placeholders else {}),
            "main_config": {
                "max_trees": cfg.max_trees,
                "early_stopping_rounds": cfg.early_stopping_rounds,
                "inner_holdout_frac": cfg.inner_holdout_frac,
                "refit_on_full_train": cfg.refit_on_full_train,
                "min_inner_train_rows": cfg.min_inner_train_rows,
                "fallback_trees": cfg.fallback_trees,
                "params": cfg.params,
            },
            "config_status": cfg.status,
            "config_sha256": cfg.sha256,
            "monotone_constraints": cfg.monotone,
            "monotone_rationale": monotone_rationale,
            "baseline_b_C": cfg.baseline_b_c,
            "head_min_rows": {
                "train": MIN_TRAIN_ROWS,
                "train_per_class": MIN_TRAIN_CLASS,
                "calibration": MIN_CAL_ROWS,
                "calibration_per_class": MIN_CAL_CLASS,
            },
            "seed": SEED,
            "libraries": {k: version(k) for k in ("lightgbm", "scikit-learn", "numpy", "polars")},
        },
    }


def refuse_before_analysis(df: pl.DataFrame, synthetic: bool, now: datetime) -> None:
    """ADR 011 (one shot) and ADR 012: nothing is fitted on committed records before the analysis time, whatever the
    cut rule. Rows of committed records name their model; synthetic rows do not, so a flag cannot hide them."""
    if df["model"].null_count() == df.height:
        return
    if synthetic:
        raise SystemExit("--synthetic given, but the rows are committed prediction records")
    if now < ANALYSIS_AT:
        raise SystemExit(f"no model is fitted on real data before {ANALYSIS_AT.isoformat()} (ADR 011, ADR 012)")


def add_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--data", type=Path, required=True, help="rows JSONL (rug-actuary-rows/v1)")
    p.add_argument("--out", type=Path, required=True, help="fitted.json path")
    p.add_argument("--cuts", type=Path, help="JSON {T_a, T_cut, T_end}; default: propose from pool quantiles")
    p.add_argument(
        "--cut-rule",
        choices=["a4-latest", "cal20-latest", "cal20pct"],
        help="mechanical cut rule (ADR 010, 011, 012) instead of --cuts; recorded in the card",
    )
    p.add_argument(
        "--validation-pools",
        type=int,
        default=0,
        help="a4-latest: minimum validation pools (0 = none); cal20-latest, cal20pct: default and minimum 100",
    )
    p.add_argument(
        "--train-heads",
        help="comma-separated heads to fit (default: all); the others stay baseline_a, e.g. 24 before 15 Dec (ADR 011)",
    )
    p.add_argument("--config", type=Path, default=CONFIG_DIR / "main-f1.json")
    p.add_argument("--monotone", type=Path, default=CONFIG_DIR / "monotone-f1.json")
    p.add_argument("--synthetic", action="store_true", help="mark the card as synthetic data")


def run(args: argparse.Namespace) -> int:
    df = load_rows(args.data)  # refuses backfill rows: ADR 007 rows are descriptive only, never training data
    refuse_before_analysis(df, bool(args.synthetic), datetime.now(UTC))
    rule: dict[str, object] | None = None
    if args.cuts and args.cut_rule:
        raise SystemExit("give --cuts or --cut-rule, not both")
    if args.cuts:
        cj = json.loads(args.cuts.read_text())
        cuts = Cuts(int(cj["T_a"]), int(cj["T_cut"]), int(cj["T_end"]))
    elif args.cut_rule == "a4-latest":
        cuts, rule = cuts_a4_latest(df, min_validation_pools=args.validation_pools)
    elif args.cut_rule == "cal20-latest":
        cuts, rule = cuts_cal20_latest(df, min_validation_pools=max(args.validation_pools, 100))
    elif args.cut_rule == "cal20pct":
        cuts, rule = cuts_cal20pct(df, min_validation_pools=max(args.validation_pools, 100))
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
    meta["backfill_rows"] = df.filter(pl.col("source") == "backfill").height  # always 0; export refuses > 0
    heads_arg = frozenset(int(x) for x in args.train_heads.split(",")) if args.train_heads else None
    fitted = train(df, cuts, cfg, rationale, meta, train_heads=heads_arg)
    if heads_arg is not None:
        fitted["card"]["train_heads"] = sorted(heads_arg)
    if rule is not None:
        fitted["card"]["splits"]["cut_rule"] = rule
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
