"""Main model (protocol P1 §5): LightGBM binary, ≤ 400 trees, ≤ 31 leaves, monotone constraints from
config/monotone-f1.json, early stopping on log loss of a pool-grouped, time-ordered inner hold-out of the TRAIN fold.

The exported booster is a trimmed `Booster.dump_model()`: only the fields inference needs. `lgbm_raw` is the exact
operation sequence of core `lightgbmRaw()` (model.ts): per tree, numerical `<=` splits with LightGBM's missing
handling, leaf values summed in tree order.
"""

import hashlib
import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import lightgbm as lgb
import numpy as np
import numpy.typing as npt
import polars as pl

from rugml import SEED
from rugml.dataset import F1_FEATURES, xy
from rugml.splits import inner_holdout

MAX_TREES = 400
MAX_LEAVES = 31
# LightGBM kZeroThreshold = 1e-35f, as a double.
ZERO_THRESHOLD = 1.0000000180025095e-35
FORCED_PARAMS: dict[str, Any] = {
    "objective": "binary",
    "sigmoid": 1.0,
    "boost_from_average": True,
    "deterministic": True,
    "force_col_wise": True,
    "num_threads": 1,
    "seed": SEED,
    "verbose": -1,
    "use_missing": True,
    "zero_as_missing": False,
}
TUNABLE = {
    "learning_rate",
    "num_leaves",
    "min_data_in_leaf",
    "lambda_l2",
    "lambda_l1",
    "feature_fraction",
    "max_bin",
    "min_sum_hessian_in_leaf",
    "max_depth",
    "min_gain_to_split",
}


class ConfigError(ValueError):
    pass


@dataclass(frozen=True)
class MainConfig:
    max_trees: int
    early_stopping_rounds: int
    inner_holdout_frac: float
    refit_on_full_train: bool
    params: dict[str, float | int]
    baseline_b_c: float
    monotone: dict[str, int]
    min_inner_train_rows: int
    fallback_trees: int
    status: dict[str, str]
    sha256: dict[str, str]

    def monotone_vector(self) -> list[int]:
        return [self.monotone.get(f, 0) for f in F1_FEATURES]

    def lgb_params(self) -> dict[str, Any]:
        return {**self.params, **FORCED_PARAMS, "monotone_constraints": self.monotone_vector()}


def load_config(main_path: Path, monotone_path: Path) -> MainConfig:
    main_bytes, mono_bytes = main_path.read_bytes(), monotone_path.read_bytes()
    main = json.loads(main_bytes)
    mono = json.loads(mono_bytes)
    if main.get("format") != "rugml-main/v1" or mono.get("format") != "rugml-monotone/v1":
        raise ConfigError("unknown config format")
    if mono.get("feature_version") != "F1":
        raise ConfigError("monotone config is not for F1")
    cons: dict[str, int] = mono["constraints"]
    for f, v in cons.items():
        if f not in F1_FEATURES or v not in (-1, 0, 1):
            raise ConfigError(f"bad monotone constraint {f}={v}")
    if set(cons) - set(mono.get("rationale", {})):
        raise ConfigError("every monotone constraint needs a rationale (model card)")
    params: dict[str, float | int] = main["params"]
    if set(params) - TUNABLE:
        raise ConfigError(f"params outside the tunable set: {sorted(set(params) - TUNABLE)}")
    if (
        int(params.get("num_leaves", 31)) > MAX_LEAVES
        or int(main["max_trees"]) > MAX_TREES
        or not 1 <= int(main["fallback_trees"]) <= MAX_TREES
    ):
        raise ConfigError("protocol P1 §5 caps: ≤ 400 trees, ≤ 31 leaves")
    return MainConfig(
        max_trees=int(main["max_trees"]),
        early_stopping_rounds=int(main["early_stopping_rounds"]),
        inner_holdout_frac=float(main["inner_holdout_frac"]),
        refit_on_full_train=bool(main["refit_on_full_train"]),
        params=params,
        baseline_b_c=float(main["baseline_b_C"]),
        monotone=cons,
        min_inner_train_rows=int(main["min_inner_train_rows"]),
        fallback_trees=int(main["fallback_trees"]),
        status={"main": str(main.get("status")), "monotone": str(mono.get("status"))},
        sha256={
            main_path.name: hashlib.sha256(main_bytes).hexdigest(),
            monotone_path.name: hashlib.sha256(mono_bytes).hexdigest(),
        },
    )


@dataclass(frozen=True)
class MainFit:
    booster: lgb.Booster
    best_iteration: int
    inner_train_rows: int
    inner_holdout_rows: int
    inner_holdout_logloss: float | None
    early_stopping: bool


def fit_main(train: pl.DataFrame, cfg: MainConfig) -> MainFit:
    """Fit one head on its train-fold rows. If fewer than `min_inner_train_rows` inner-train rows survive the
    purge, there is no early stopping: the pre-declared `fallback_trees` are fitted on the whole train fold."""
    inner_tr, inner_ho = inner_holdout(train, cfg.inner_holdout_frac)
    a, b = xy(inner_tr), xy(inner_ho)
    params = cfg.lgb_params()
    names = list(F1_FEATURES)
    if len(a.y) < cfg.min_inner_train_rows:
        full = xy(train)
        booster = lgb.train(params, lgb.Dataset(full.x, full.y, feature_name=names), num_boost_round=cfg.fallback_trees)
        return MainFit(booster, cfg.fallback_trees, len(a.y), len(b.y), None, False)
    d_tr = lgb.Dataset(a.x, a.y, feature_name=names, free_raw_data=False)
    d_ho = lgb.Dataset(b.x, b.y, feature_name=names, reference=d_tr, free_raw_data=False)
    evals: dict[str, Any] = {}
    es = lgb.train(
        {**params, "metric": "binary_logloss"},
        d_tr,
        num_boost_round=cfg.max_trees,
        valid_sets=[d_ho],
        valid_names=["inner_holdout"],
        callbacks=[lgb.early_stopping(cfg.early_stopping_rounds, verbose=False), lgb.record_evaluation(evals)],
    )
    best = max(1, int(es.best_iteration or cfg.max_trees))
    ho_loss = float(evals["inner_holdout"]["binary_logloss"][best - 1])
    if cfg.refit_on_full_train:
        full = xy(train)
        booster = lgb.train(params, lgb.Dataset(full.x, full.y, feature_name=names), num_boost_round=best)
    else:
        booster = lgb.train(params, d_tr, num_boost_round=best)
    return MainFit(booster, best, len(a.y), len(b.y), ho_loss, True)


def _trim_node(n: dict[str, Any]) -> dict[str, Any]:
    if "leaf_value" in n:
        return {"leaf_value": float(n["leaf_value"])}
    if n["decision_type"] != "<=":
        raise ConfigError(f"only numerical splits are supported, got {n['decision_type']}")
    if n["missing_type"] not in ("None", "NaN", "Zero"):
        raise ConfigError(f"unknown missing_type {n['missing_type']}")
    return {
        "split_feature": int(n["split_feature"]),
        "threshold": float(n["threshold"]),
        "decision_type": "<=",
        "default_left": bool(n["default_left"]),
        "missing_type": n["missing_type"],
        "left_child": _trim_node(n["left_child"]),
        "right_child": _trim_node(n["right_child"]),
    }


def trim_dump(booster: lgb.Booster) -> dict[str, Any]:
    d = booster.dump_model()
    if d["objective"] != "binary sigmoid:1" or d["num_class"] != 1 or d["num_tree_per_iteration"] != 1:
        raise ConfigError(f"unsupported booster: objective={d['objective']} num_class={d['num_class']}")
    if d["average_output"]:
        raise ConfigError("average_output (random forest) is not supported")
    if d["feature_names"] != list(F1_FEATURES):
        raise ConfigError("booster features differ from F1")
    return {
        "version": d["version"],
        "objective": d["objective"],
        "num_tree_per_iteration": 1,
        "max_feature_idx": int(d["max_feature_idx"]),
        "feature_names": list(d["feature_names"]),
        "monotone_constraints": [int(v) for v in d["monotone_constraints"]],
        "tree_info": [
            {
                "tree_index": int(t["tree_index"]),
                "num_leaves": int(t["num_leaves"]),
                "shrinkage": float(t["shrinkage"]),
                "tree_structure": _trim_node(t["tree_structure"]),
            }
            for t in d["tree_info"]
        ],
    }


def _go_left(n: dict[str, Any], x: list[float]) -> bool:
    fval = x[n["split_feature"]]
    mt = n["missing_type"]
    if math.isnan(fval) and mt != "NaN":
        fval = 0.0
    if (mt == "Zero" and -ZERO_THRESHOLD <= fval <= ZERO_THRESHOLD) or (mt == "NaN" and math.isnan(fval)):
        return bool(n["default_left"])
    return bool(fval <= n["threshold"])


def lgbm_raw(dump: dict[str, Any], x: list[float]) -> float:
    """Raw score (log-odds): leaf values summed in tree order, starting from 0."""
    total = 0.0
    for t in dump["tree_info"]:
        n = t["tree_structure"]
        while "leaf_value" not in n:
            n = n["left_child"] if _go_left(n, x) else n["right_child"]
        total += n["leaf_value"]
    return total


def booster_raw(booster: lgb.Booster, x: npt.NDArray[np.float64]) -> npt.NDArray[np.float64]:
    out: npt.NDArray[np.float64] = np.asarray(booster.predict(x, raw_score=True), dtype=np.float64)
    return out
