"""`rugml golden`: 200 parity vectors for core model.ts (BUILD_SPEC §7.6: 1e-9 raw, 1e-12 calibrated).

Vectors: edge cases (all NaN, all zero, values exactly at split thresholds, NaN / zero / ±1e12 in split features)
plus feature vectors sampled (seeded) from the rows, preferring the validation fold. Expected values come from the
Python reference evaluator on the exported model.json (infer.py), which train.py has checked against LightGBM and
scikit-learn.
"""

import argparse
import json
import math
from pathlib import Path
from typing import Any

import numpy as np
import polars as pl

from rugml import SEED
from rugml.dataset import DEXES, F1_FEATURES, HEADS_H, OFFSETS_H, load_rows, matrix
from rugml.infer import Scored, load_model, predict, score_head_model
from rugml.splits import Cuts, assign_folds

GOLDEN_FORMAT = "rug-actuary-golden/v1"
N_VECTORS = 200
TOL = {"raw": 1e-9, "calibrated": 1e-12}


def _root_splits(model: dict[str, Any], k: int) -> list[tuple[int, float]]:
    out: list[tuple[int, float]] = []
    for h in HEADS_H:
        head = model["heads"][str(h)]
        if head["kind"] != "lightgbm":
            continue
        for t in head["lightgbm"]["tree_info"][:k]:
            n = t["tree_structure"]
            if "split_feature" in n:
                out.append((int(n["split_feature"]), float(n["threshold"])))
    return out


def _edge_vectors(model: dict[str, Any], base: list[float]) -> list[tuple[str, list[float]]]:
    out: list[tuple[str, list[float]]] = [
        ("all-nan", [math.nan] * len(F1_FEATURES)),
        ("all-zero", [0.0] * len(F1_FEATURES)),
    ]
    for i, (f, thr) in enumerate(_root_splits(model, 6)):
        for tag, v in (("at-threshold", thr), ("nan", math.nan), ("zero", 0.0), ("big", 1e12 * (-1) ** i)):
            x = list(base)
            x[f] = v
            out.append((f"{tag}:{F1_FEATURES[f]}:{i}", x))
    return out


def _scored(s: Scored | None) -> dict[str, float] | None:
    return None if s is None else {"raw": s.raw, "p_raw": s.p_raw, "p_cal": s.p_cal}


def build_golden(model: dict[str, Any], df: pl.DataFrame, n: int = N_VECTORS) -> dict[str, Any]:
    rng = np.random.default_rng(SEED)
    splits = model.get("splits")
    if splits is not None:
        df = assign_folds(df, Cuts(splits["T_a"], splits["T_cut"], splits["T_end"])).sort(
            pl.col("fold") != "validation", "prediction_id"
        )
    points = df.unique(["pool", "offset_h"], keep="first", maintain_order=True)
    x_all = matrix(points)
    base = [float(v) for v in x_all[0]]
    edges = _edge_vectors(model, base)[: n // 4]
    take = rng.choice(len(points), size=min(n - len(edges), len(points)), replace=False)
    vectors: list[tuple[str, list[float], str, int]] = []
    for i, (tag, x) in enumerate(edges):
        vectors.append((f"edge:{tag}", x, DEXES[i % 2], OFFSETS_H[i % 4]))
    for i in sorted(int(t) for t in take):
        r = points.row(i, named=True)
        vectors.append((f"row:{r['pool']}:{r['offset_h']}", [float(v) for v in x_all[i]], r["dex"], r["offset_h"]))

    out = []
    for vid, x, dex, off in vectors:
        heads: dict[str, Any] = {}
        for h in HEADS_H:
            hk = str(h)
            main = score_head_model(model["heads"][hk], x)
            b_head = model.get("baseline_b", {}).get("heads", {}).get(hk)
            b = score_head_model(b_head, x) if b_head is not None else None
            pr = predict(model, h, dex, off, x)
            heads[hk] = {"main": _scored(main), "b": _scored(b), "p": pr.p, "p_a": pr.p_a, "p_b": pr.p_b}
        out.append(
            {
                "id": vid,
                "dex": dex,
                "offset_h": off,
                "features": {f: (None if math.isnan(v) else v) for f, v in zip(F1_FEATURES, x, strict=True)},
                "heads": heads,
            }
        )
    return {"format": GOLDEN_FORMAT, "model_hash": model["model_hash"], "tolerance": TOL, "vectors": out}


def add_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--model", type=Path, required=True)
    p.add_argument("--data", type=Path, required=True)
    p.add_argument("--out", type=Path, required=True)


def run(args: argparse.Namespace) -> int:
    model = load_model(args.model)
    g = build_golden(model, load_rows(args.data))
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(g, allow_nan=False, separators=(",", ":")) + "\n")
    print(json.dumps({"out": str(args.out), "vectors": len(g["vectors"]), "model_hash": g["model_hash"]}))
    return 0
