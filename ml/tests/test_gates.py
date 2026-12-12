import argparse
import copy
import json
from datetime import UTC, datetime, tzinfo
from pathlib import Path
from typing import Any

import polars as pl
import pytest

from rugml import train
from rugml.dataset import rows_to_frame
from rugml.gates import ANALYSIS_AT, calibration_levels, check_gates
from rugml.splits import Cuts, SplitError, assign_folds, cuts_cal20_latest, cuts_cal20pct, fold
from rugml.synth import generate
from rugml.train import refuse_before_analysis

M1 = Path(__file__).resolve().parents[2] / "docs" / "decisions" / "data" / "m1" / "model.json"


@pytest.fixture(scope="module")
def m1() -> dict[str, Any]:
    return json.loads(M1.read_text())


def _passing(m1: dict[str, Any]) -> dict[str, Any]:
    m = copy.deepcopy(m1)
    m["card"]["splits"]["cut_rule"] = {
        "rule": "cal20pct (ADR 012)",
        "min_validation_pools": 100,
        "calibration_pool_percent": 20,
        "fold_pools": {"train": 800, "calibration": 200},
        "minimums": {"train": 100, "train_per_class": 10, "calibration": 50, "calibration_per_class": 20},
    }
    m["heads"]["24"]["calibration"] = {
        "kind": "isotonic",
        "x": [0.1, 0.3, 0.5, 0.7, 0.8, 0.9],
        "y": [0.1, 0.25, 0.4, 0.55, 0.7, 0.999],
    }
    return m


def test_m1_fails_level_and_rule_gates(m1: dict[str, Any]) -> None:
    assert calibration_levels(m1) == [0.2, 0.833333]
    fails = check_gates(m1)
    assert any("cut rule" in f for f in fails)
    assert any("distinct levels" in f for f in fails)


def test_passing_model(m1: dict[str, Any]) -> None:
    m = _passing(m1)
    assert calibration_levels(m) == [0.1, 0.25, 0.4, 0.55, 0.7]
    assert check_gates(m, now=ANALYSIS_AT) == []


@pytest.mark.parametrize(
    "mutate, needle",
    [
        (lambda m: m.update(kind="rates"), "rates"),
        (lambda m: m["heads"].update({"24": {"kind": "baseline_a"}}), "not trained"),
        (lambda m: m["card"]["data"].update(synthetic=True), "synthetic"),
        (lambda m: m["card"]["data"].update(backfill_rows=3), "backfill"),
        (lambda m: m["card"]["splits"]["cut_rule"].update(min_validation_pools=0), "validation pools"),
        (lambda m: m["heads"].update({"72": copy.deepcopy(m["heads"]["24"])}), "72 h head is trained"),
        (lambda m: m["heads"].update({"168": copy.deepcopy(m["heads"]["24"])}), "168 h head is trained"),
        (lambda m: m.update(loss_head=72), "loss_head"),
        (lambda m: m["card"]["splits"]["cut_rule"]["fold_pools"].update(calibration=199), "20%"),
        (lambda m: m["card"]["splits"]["cut_rule"]["minimums"].update(calibration_per_class=5), "minimums"),
        (lambda m: m["heads"]["24"]["calibration"].update(y=[0.1, 0.2, 0.2, 0.3, 0.99, 0.999]), "distinct levels"),
    ],
)
def test_each_gate_fails_alone(m1: dict[str, Any], mutate: Any, needle: str) -> None:
    m = _passing(m1)
    mutate(m)
    fails = check_gates(m, now=ANALYSIS_AT)
    assert any(needle in f for f in fails)
    if needle != "not trained":  # an untrained head has no isotonic map either
        assert len(fails) == 1


def _counts(df: pl.DataFrame, cuts: Cuts, name: str) -> tuple[int, int]:
    r = assign_folds(df.filter((pl.col("h") == 24) & pl.col("y").is_not_null()), cuts).filter(pl.col("fold") == name)
    d = int(r["y"].sum() or 0)
    return r.height, min(d, r.height - d)


def test_cal20_latest_is_the_latest_qualifying_hour() -> None:
    df = rows_to_frame(generate(n_pools=600, days=20))
    cuts, rule = cuts_cal20_latest(df, min_validation_pools=20)
    assert rule["rule"] == "cal20-latest (ADR 011)"
    tr, cal = _counts(df, cuts, "train"), _counts(df, cuts, "calibration")
    assert tr[0] >= 100 and tr[1] >= 10 and cal[0] >= 50 and cal[1] >= 20
    if cuts.T_a + 3600 < cuts.T_cut:
        later = Cuts(cuts.T_a + 3600, cuts.T_cut, cuts.T_end)
        tr2, cal2 = _counts(df, later, "train"), _counts(df, later, "calibration")
        assert not (tr2[0] >= 100 and tr2[1] >= 10 and cal2[0] >= 50 and cal2[1] >= 20)


def test_cal20_latest_refuses_when_too_few_survivors() -> None:
    df = rows_to_frame(generate(n_pools=60, days=6))
    with pytest.raises(SplitError):
        cuts_cal20_latest(df, min_validation_pools=10)


def test_levels_count_committed_values_after_the_clip(m1: dict[str, Any]) -> None:
    m = _passing(m1)
    m["heads"]["24"]["calibration"]["y"] = [0.0, 0.0002, 0.0005, 0.001, 0.3, 1.0]
    assert calibration_levels(m) == [0.001, 0.3]
    assert any("distinct levels" in f for f in check_gates(m))


def test_new_rule_is_locked_before_the_analysis_time(m1: dict[str, Any]) -> None:
    before = datetime(2026, 12, 14, 23, 59, tzinfo=UTC)
    assert any("one shot" in f for f in check_gates(_passing(m1), now=before))
    synthetic = rows_to_frame(generate(n_pools=20, days=5))
    real = synthetic.with_columns(pl.lit("a" * 64).alias("model"))
    refuse_before_analysis(synthetic, True, before)
    refuse_before_analysis(real, False, ANALYSIS_AT)
    with pytest.raises(SystemExit, match="no model is fitted"):
        refuse_before_analysis(real, False, before)
    with pytest.raises(SystemExit, match="committed prediction records"):
        refuse_before_analysis(real, True, ANALYSIS_AT)  # the flag cannot hide real rows


def test_m3_still_reproduces_its_gate_result() -> None:
    m3 = json.loads((M1.parents[1] / "m3" / "model.json").read_text())
    now = datetime(2026, 12, 12, 7, 46, tzinfo=UTC)
    fails = check_gates(m3, now=now, required_rule="cal20-latest (ADR 011)")
    assert len(fails) == 1 and "4 distinct levels" in fails[0]


def _pool_share(df: pl.DataFrame, cuts: Cuts) -> tuple[int, int]:
    r = df.filter((pl.col("h") == 24) & pl.col("y").is_not_null())
    return fold(r, cuts, "train")["pool"].n_unique(), fold(r, cuts, "calibration")["pool"].n_unique()


@pytest.mark.parametrize("n_pools", [600, 1200, 2400])
def test_cal20pct_holds_the_share_at_the_latest_hour(n_pools: int) -> None:
    df = rows_to_frame(generate(n_pools=n_pools, days=20))
    cuts, rule = cuts_cal20pct(df)
    assert rule["rule"] == "cal20pct (ADR 012)"
    tr, cal = _pool_share(df, cuts)
    assert rule["fold_pools"] == {"train": tr, "calibration": cal}
    assert cal >= 0.2 * (tr + cal)
    assert min(_counts(df, cuts, "calibration")) >= 20 and _counts(df, cuts, "train")[1] >= 10
    if cuts.T_a + 3600 < cuts.T_cut:
        tr2, cal2 = _pool_share(df, Cuts(cuts.T_a + 3600, cuts.T_cut, cuts.T_end))
        assert cal2 < 0.2 * (tr2 + cal2)


def test_cal20pct_calibration_grows_with_the_data_and_cal20_latest_does_not() -> None:
    small = rows_to_frame(generate(n_pools=600, days=20))
    large = rows_to_frame(generate(n_pools=2400, days=20))
    new = [_counts(d, cuts_cal20pct(d)[0], "calibration")[1] for d in (small, large)]
    old = [_counts(d, cuts_cal20_latest(d)[0], "calibration")[1] for d in (small, large)]
    assert new[1] > 2 * new[0]
    assert old[1] < 2 * 20


def _qualifies(df: pl.DataFrame, cuts: Cuts) -> bool:
    tr, cal = _counts(df, cuts, "train"), _counts(df, cuts, "calibration")
    n_tr, n_cal = _pool_share(df, cuts)
    share = n_cal * 5 >= n_tr + n_cal
    return share and tr[0] >= 100 and tr[1] >= 10 and cal[0] >= 50 and cal[1] >= 20


@pytest.mark.parametrize("n_pools, seed", [(400, 1), (700, 2), (1500, 3)])
def test_cal20pct_equals_a_brute_force_search(n_pools: int, seed: int) -> None:
    df = rows_to_frame(generate(n_pools=n_pools, days=20, seed=seed))
    r = df.filter((pl.col("h") == 24) & pl.col("y").is_not_null())
    t_end = int(r["e"].max()) // 3600 * 3600  # type: ignore[arg-type]
    first = int(r["pool_created_at"].min())  # type: ignore[arg-type]

    def n_val(t: int) -> int:
        return r.filter((pl.col("pool_created_at") >= t) & (pl.col("e") <= t_end))["pool"].n_unique()

    t_cut = next(t for t in range(t_end, first, -3600) if n_val(t) >= 100)
    hours = range(t_cut - 3600, first, -3600)
    want = next((t for t in hours if _qualifies(df, Cuts(t, t_cut, t_end))), None)
    if want is None:
        with pytest.raises(SplitError):
            cuts_cal20pct(df)
    else:
        assert cuts_cal20pct(df)[0] == Cuts(want, t_cut, t_end)


def test_cal20pct_survival_minimum_can_bind_instead_of_the_share() -> None:
    df = rows_to_frame(generate(n_pools=1200, days=20))
    keep = (pl.col("y") == 1) | (pl.col("pool").str.slice(-1).is_in(["0"]))  # few survivals
    rare = df.filter(keep | pl.col("y").is_null())
    cuts, _ = cuts_cal20pct(rare)
    tr, cal = _pool_share(rare, Cuts(cuts.T_a + 3600, cuts.T_cut, cuts.T_end))
    assert 5 * cal >= tr + cal  # one hour later the share still holds, so the class minimum decided
    assert _counts(rare, cuts, "calibration")[1] >= 20


def test_cal20pct_refuses_without_enough_data() -> None:
    few = rows_to_frame(generate(n_pools=60, days=6))
    with pytest.raises(SplitError):
        cuts_cal20pct(few)
    with pytest.raises(SplitError, match="no resolved"):
        cuts_cal20pct(few.filter(pl.col("h") != 24))


@pytest.mark.parametrize("cut_rule", [None, "a4-latest", "cal20-latest", "cal20pct"])
def test_train_command_refuses_committed_rows_before_the_analysis_time(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, cut_rule: str | None
) -> None:
    class Before(datetime):
        @classmethod
        def now(cls, tz: tzinfo | None = None) -> "Before":
            return cls(2026, 12, 14, 23, 59, tzinfo=UTC)

    monkeypatch.setattr(train, "datetime", Before)
    data = tmp_path / "rows.jsonl"
    data.write_text("\n".join(json.dumps({**r, "model": "a" * 64}) for r in generate(n_pools=30, days=3)) + "\n")
    p = argparse.ArgumentParser()
    train.add_args(p)
    argv = ["--data", str(data), "--out", str(tmp_path / "fitted.json")]
    with pytest.raises(SystemExit, match="no model is fitted on real data"):
        train.run(p.parse_args([*argv, *(["--cut-rule", cut_rule] if cut_rule else [])]))
    assert not (tmp_path / "fitted.json").exists()
