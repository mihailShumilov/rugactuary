"""rugml pull: reads the engine export (no CoinGecko call), validates rows, splits forward / backfill (ADR 007)."""

import copy
import gzip
import hashlib
import json
from pathlib import Path
from typing import Any

import pytest

from rugml.cli import main
from rugml.data import pull
from rugml.dataset import ROWS_FORMAT, SchemaMismatch, load_rows, rows_to_frame
from rugml.export import ExportError, check_no_backfill
from rugml.synth import generate


def _backfill(r: dict[str, Any], i: int) -> dict[str, Any]:
    b = copy.deepcopy(r)
    b["prediction_id"] = f"bf:{r['pool']}:{r['offset_h']}:{r['h']}:{i}"
    b["s"] = b["t0"]
    b["e"] = (b["t0"] + b["h"] * 3600) // 3600 * 3600
    b["model"] = b["p_death"] = b["p_a"] = b["p_b"] = None
    status_pi = "alive" if b["status"] == "unresolvable" else b["status"]
    b["status"] = "dead" if status_pi == "dead" else "unresolvable"
    b["source"] = "backfill"
    b["provenance"] = {
        "label_variant": "L1-PI",
        "status_pi": status_pi,
        "strict_l1": "dead" if status_pi == "dead" else "unresolvable:reserve",
        "reserve_observed": False,
        "scope_reserve": "proxy",
        "min_vol_6h_usd": 1000.0,
        "run_id": "bf-test",
        "raw_keys": [],
    }
    return b


@pytest.fixture(scope="module")
def export_rows() -> list[dict[str, Any]]:
    fwd = generate(n_pools=40, days=6)
    for r in fwd:
        r["source"] = "forward"
        r["provenance"] = {"commit_batch": "c-x", "resolve_batch": "r-x"}
    return fwd + [_backfill(r, i) for i, r in enumerate(fwd[:25])]


def _write_export(rows: list[dict[str, Any]], path: Path) -> str:
    text = "".join(json.dumps(r, separators=(",", ":")) + "\n" for r in rows).encode()
    path.write_bytes(gzip.compress(text))
    return hashlib.sha256(text).hexdigest()


def test_pull_splits_and_validates(tmp_path: Path, export_rows: list[dict[str, Any]]) -> None:
    src = tmp_path / "2026-12-10.jsonl.gz"
    sha = _write_export(export_rows, src)
    out = tmp_path / "data"
    res = pull(src, out, {"format": ROWS_FORMAT, "sha256_jsonl": sha}, str(src))
    assert res["manifest_checked"] is True
    assert res["counts"]["backfill"]["rows"] == 25
    assert res["counts"]["forward"]["rows"] == len(export_rows) - 25
    # The forward file is the P1 training input and loads without opting in to backfill rows.
    fwd = load_rows(out / "rows-forward.jsonl")
    assert set(fwd["source"].to_list()) == {"forward"}
    with pytest.raises(SchemaMismatch, match="backfill"):
        load_rows(out / "rows-backfill.jsonl")
    bf = load_rows(out / "rows-backfill.jsonl", allow_backfill=True)
    assert bf.height == 25 and bf["model"].null_count() == 25
    assert json.loads((out / "pull-manifest.json").read_text())["sha256_jsonl"] == sha


def test_pull_refuses_a_manifest_mismatch_and_bad_rows(tmp_path: Path, export_rows: list[dict[str, Any]]) -> None:
    src = tmp_path / "x.jsonl.gz"
    _write_export(export_rows, src)
    with pytest.raises(SchemaMismatch, match="manifest"):
        pull(src, tmp_path / "d", {"format": ROWS_FORMAT, "sha256_jsonl": "0" * 64}, "x")
    bad = copy.deepcopy(export_rows)
    bad[-1]["p_death"] = 0.5  # a backfill row with a probability
    _write_export(bad, src)
    with pytest.raises(SchemaMismatch, match="backfill rows have"):
        pull(src, tmp_path / "d", None, "x")
    bad = copy.deepcopy(export_rows)
    bad[-1]["provenance"]["reserve_observed"] = True
    with pytest.raises(SchemaMismatch, match="L1-PI"):
        rows_to_frame(bad, allow_backfill=True)


def test_pull_cli_reads_a_plain_jsonl(tmp_path: Path, export_rows: list[dict[str, Any]]) -> None:
    src = tmp_path / "x.jsonl"
    src.write_text("".join(json.dumps(r) + "\n" for r in export_rows))
    assert main(["pull", "--src", str(src), "--out", str(tmp_path / "o")]) == 0
    assert (tmp_path / "o" / "rows-forward.jsonl").exists()


def test_rows_without_source_are_forward(export_rows: list[dict[str, Any]]) -> None:
    legacy = [{k: v for k, v in r.items() if k not in ("source", "provenance")} for r in export_rows[:5]]
    assert set(rows_to_frame(legacy)["source"].to_list()) == {"forward"}


def test_backfill_status_is_strict_l1(export_rows: list[dict[str, Any]]) -> None:
    bad = copy.deepcopy(export_rows)
    bad[-1]["status"] = "alive"  # an L1-PI "alive" must never appear in the strict-L1 status column
    with pytest.raises(SchemaMismatch, match="strict L1"):
        rows_to_frame(bad, allow_backfill=True)


def test_train_refuses_backfill_rows(tmp_path: Path, export_rows: list[dict[str, Any]]) -> None:
    src = tmp_path / "mixed.jsonl"
    src.write_text("".join(json.dumps(r) + "\n" for r in export_rows))
    with pytest.raises(SchemaMismatch, match="backfill"):
        main(["train", "--data", str(src), "--out", str(tmp_path / "f.json"), "--synthetic"])
    with pytest.raises(SystemExit):  # the old opt-in path is gone
        main(["train", "--data", str(src), "--out", str(tmp_path / "f.json"), "--allow-backfill"])


@pytest.mark.parametrize("data", [{"backfill_rows": 3}, {"backfill_rows": 0, "protocol_deviation": "x"}])
def test_export_refuses_a_card_with_backfill_rows(data: dict[str, Any]) -> None:
    with pytest.raises(ExportError, match="backfill"):
        check_no_backfill({"card": {"data": data}})
    check_no_backfill({"card": {"data": {"backfill_rows": 0}}})


def test_pull_of_one_source_never_overwrites_the_other(tmp_path: Path, export_rows: list[dict[str, Any]]) -> None:
    fwd = [r for r in export_rows if r["source"] == "forward"]
    bf = [r for r in export_rows if r["source"] == "backfill"]
    out = tmp_path / "data"
    _write_export(fwd, tmp_path / "f.jsonl.gz")
    _write_export(bf, tmp_path / "b.jsonl.gz")
    pull(tmp_path / "f.jsonl.gz", out, None, "f")
    pull(tmp_path / "b.jsonl.gz", out, None, "b")
    assert load_rows(out / "rows-forward.jsonl").height == len(fwd)
    assert load_rows(out / "rows-backfill.jsonl", allow_backfill=True).height == len(bf)
    assert (out / "pull-manifest-backfill.json").exists()
