"""End-to-end on synthetic data: train → export → golden → evaluate, and the committed core parity fixtures."""

import json
import math
from pathlib import Path
from typing import Any

import numpy as np
import polars as pl
import pytest

from rugml.cli import main
from rugml.dataset import F1_FEATURES, HEADS_H, load_rows, matrix
from rugml.evaluate import AlreadyScored
from rugml.infer import load_model, predict, score_head_model
from rugml.jcs import loads_js, model_hash
from rugml.splits import Cuts, fold
from rugml.synth import true_logit

ML = Path(__file__).resolve().parents[1]
CORE_FIXTURES = ML.parent / "packages" / "core" / "fixtures"
LOSS = ML / "tests" / "fixtures" / "loss-synthetic.json"


@pytest.fixture(scope="module")
def run(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Path]:
    d = tmp_path_factory.mktemp("pipe")
    p = {k: d / f"{k}.json" for k in ("fitted", "model", "golden", "report", "ledger")}
    p["rows"] = d / "rows.jsonl"
    assert main(["synth", "--out", str(p["rows"]), "--pools", "1500", "--days", "60"]) == 0
    assert main(["train", "--data", str(p["rows"]), "--out", str(p["fitted"]), "--synthetic"]) == 0
    assert (
        main(
            [
                "export",
                "--fitted",
                str(p["fitted"]),
                "--loss",
                str(LOSS),
                "--model-id",
                "T",
                "--trained-at",
                "2026-12-03T00:00:00Z",
                "--out",
                str(p["model"]),
            ]
        )
        == 0
    )
    assert main(["golden", "--model", str(p["model"]), "--data", str(p["rows"]), "--out", str(p["golden"])]) == 0
    return p


def test_model_json_shape_and_hash(run: dict[str, Path]) -> None:
    m = load_model(run["model"])
    assert m["kind"] == "lightgbm" and m["features"] == list(F1_FEATURES)
    assert set(m["heads"]) == {"24", "72", "168"}
    assert all(m["heads"][h]["kind"] == "lightgbm" for h in m["heads"])  # 60 days: every head trains
    for h in m["heads"].values():
        assert len(h["lightgbm"]["tree_info"]) <= 400
        assert all(t["num_leaves"] <= 31 for t in h["lightgbm"]["tree_info"])
        assert h["lightgbm"]["monotone_constraints"][F1_FEATURES.index("dev_sold_frac")] == 1
    s = m["splits"]
    assert s["T_a"] < s["T_cut"] <= s["T_end"]
    assert m["card"]["monotone_constraints"]["dev_sold_frac"] == 1
    assert set(m["baseline_b"]["heads"]) == {"24", "72", "168"}


def test_main_learns_the_known_signal(run: dict[str, Path]) -> None:
    """On the validation fold the calibrated main model beats the base rate and tracks the true probability."""
    m = load_model(run["model"])
    df = load_rows(run["rows"])
    s = m["splits"]
    cuts = Cuts(s["T_a"], s["T_cut"], s["T_end"])
    for h in (24, 72):
        val = fold(df.filter(pl.col("h") == h), cuts, "validation").filter(pl.col("y").is_not_null())
        x = matrix(val)
        y = val["y"].to_numpy().astype(np.float64)
        preds = [
            predict(m, h, d, o, list(map(float, xi)))
            for d, o, xi in zip(val["dex"].to_list(), val["offset_h"].to_list(), x, strict=True)
        ]
        p = np.array([q.p for q in preds])
        pa = np.array([q.p_a for q in preds])
        assert np.mean((p - y) ** 2) < np.mean((pa - y) ** 2) - 0.01
        # The known (non-latent) part of the generating logit; u is latent, so the correlation is not perfect.
        known = [
            true_logit(dict(zip(F1_FEATURES, map(float, xi), strict=True)), 0.0, h, o)
            for xi, o in zip(x, val["offset_h"].to_list(), strict=True)
        ]
        assert np.corrcoef(known, p)[0, 1] > 0.5


def test_golden_vectors(run: dict[str, Path]) -> None:
    g = json.loads(run["golden"].read_text())
    assert len(g["vectors"]) == 200
    assert g["model_hash"] == load_model(run["model"])["model_hash"]
    assert any(v["id"] == "edge:all-nan" for v in g["vectors"])
    assert any(v["id"].startswith("edge:at-threshold") for v in g["vectors"])


def test_evaluate_once_per_hash(run: dict[str, Path]) -> None:
    args = [
        "evaluate",
        "--model",
        str(run["model"]),
        "--data",
        str(run["rows"]),
        "--out",
        str(run["report"]),
        "--ledger",
        str(run["ledger"]),
    ]
    assert main(args) == 0
    rep = json.loads(run["report"].read_text())
    h72 = rep["heads"]["72"]
    assert h72["status"] == "evaluated"
    assert {"main", "baseline_a", "baseline_b"} <= set(h72["models"])
    assert h72["paired_delta_brier"]["main_minus_baseline_a"]["delta"] < 0
    assert len(h72["reliability_main"]) == 10
    with pytest.raises(AlreadyScored):
        main(args)


def _committed(name: str) -> Any:
    return loads_js((CORE_FIXTURES / name).read_text())


def test_committed_fixture_hashes_recompute_in_python() -> None:
    for name in ("model-synthetic.json", "model-synthetic-logistic.json"):
        m = _committed(name)
        assert model_hash(m) == m["model_hash"]


def test_committed_golden_matches_python_reference() -> None:
    """The committed golden.json is what the Python reference computes from the committed model.json."""
    m = _committed("model-synthetic.json")
    g = _committed("golden-synthetic.json")
    assert g["model_hash"] == m["model_hash"]
    for v in g["vectors"]:
        x = [math.nan if v["features"][f] is None else float(v["features"][f]) for f in F1_FEATURES]
        for h in HEADS_H:
            exp = v["heads"][str(h)]
            s = score_head_model(m["heads"][str(h)], x)
            if s is None:
                assert exp["main"] is None
            else:
                assert (s.raw, s.p_raw, s.p_cal) == (exp["main"]["raw"], exp["main"]["p_raw"], exp["main"]["p_cal"])
            pr = predict(m, h, v["dex"], v["offset_h"], x)
            assert (pr.p, pr.p_a, pr.p_b) == (exp["p"], exp["p_a"], exp["p_b"])
