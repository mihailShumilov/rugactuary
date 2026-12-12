import argparse
import gzip
import hashlib
import json
from pathlib import Path
from typing import Any

import pytest

from rugml import nightly
from rugml.losses import LossError
from rugml.synth import generate

TOKEN = "t" * 40


class FakeEngine(nightly.Engine):
    """Answers the /retrain calls from memory and records the order of the writes."""

    def __init__(self, rows: bytes, refusal: str | None, build_status: str = "passed") -> None:
        super().__init__("https://engine.test", TOKEN)
        self.rows, self.refusal, self.build_status = rows, refusal, build_status
        self.sha = hashlib.sha256(rows).hexdigest()
        self.calls: list[str] = []
        self.pending: str | None = None
        self.bodies: dict[str, Any] = {}

    def call(self, path: str, body: dict[str, Any] | None = None) -> bytes:
        self.calls.append(path)
        self.bodies[path] = body
        manifest = {"format": "rug-actuary-rows/v1", "sha256_jsonl": self.sha, "created_at": 1_797_305_100}
        if path.endswith(".jsonl.gz"):
            return gzip.compress(self.rows)
        answers: dict[str, Any] = {
            "status": {
                "date": "2026-12-15",
                "build_allowed": True,
                "release_refusal": self.refusal,
                "active_model_hash": "a" * 64,
                "pending_release": self.pending,
                "export": manifest,
            },
            "build": {"status": self.build_status},
            "commit": {"state": "confirmed", "txSig": "5" * 88, "blockTime": 1_700_000_000},
            "validation": {"recorded": True},
            "activate": {"activated": True},
        }
        return json.dumps(manifest if path.endswith("manifest.json") else answers[path]).encode()


@pytest.fixture(scope="module")
def rows() -> bytes:
    lines = [json.dumps({**r, "source": "forward"}, sort_keys=True) for r in generate(n_pools=1200, days=20)]
    return ("\n".join(lines) + "\n").encode()


def _run(monkeypatch: pytest.MonkeyPatch, tmp: Path, engine: FakeEngine) -> int:
    monkeypatch.setenv("ENGINE_URL", "https://engine.test")
    monkeypatch.setenv("RETRAIN_TOKEN", TOKEN)
    monkeypatch.setattr(nightly, "Engine", lambda *_: engine)
    monkeypatch.setattr(nightly, "parity_failures", lambda _: [])
    monkeypatch.setattr(nightly, "switched_on", lambda: True)
    return nightly.run(argparse.Namespace(out=tmp))


def test_full_run_scores_after_the_memo_and_activates_last(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, rows: bytes
) -> None:
    e = FakeEngine(rows, refusal=None)
    assert _run(monkeypatch, tmp_path, e) == 0
    assert e.calls[-4:] == ["build", "commit", "validation", "activate"]
    model = e.bodies["build"]["model"]
    assert model["trained_at"] == "2026-12-15T03:25:00Z"  # the export time
    assert model["card"]["splits"]["cut_rule"]["rule"] == "cal20pct (ADR 012)"
    assert model["heads"]["72"]["kind"] == "baseline_a"
    assert model["loss_head"] == 24
    assert e.bodies["validation"]["report"]["model_hash"] == model["model_hash"]


def test_rerun_gives_the_same_hash(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, rows: bytes) -> None:
    hashes = []
    for i in range(2):
        e = FakeEngine(rows, refusal="the confirmatory result is does_not_beat_a")
        _run(monkeypatch, tmp_path / str(i), e)
        assert e.calls[-1] == "build"  # recorded, never committed, scored or activated
        hashes.append(e.bodies["build"]["model"]["model_hash"])
    assert hashes[0] == hashes[1]


def test_a_failed_gate_stops_after_the_record(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, rows: bytes) -> None:
    e = FakeEngine(rows, refusal=None, build_status="gate_failed")
    assert _run(monkeypatch, tmp_path, e) == 0
    assert e.calls[-1] == "build"


def test_too_little_data_is_recorded_as_no_split(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    few = "\n".join(json.dumps({**r, "source": "forward"}) for r in generate(n_pools=40, days=5)) + "\n"
    e = FakeEngine(few.encode(), refusal=None)
    assert _run(monkeypatch, tmp_path, e) == 0
    assert e.bodies["build"]["status"] == "no_split"
    assert e.calls[-1] == "build"


def test_a_failed_step_is_recorded(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, rows: bytes) -> None:
    def fail(*_: Any) -> dict[str, Any]:
        raise LossError("no dead rows")

    monkeypatch.setattr(nightly, "build", fail)
    e = FakeEngine(rows, refusal=None)
    assert _run(monkeypatch, tmp_path, e) == 0
    assert e.bodies["build"]["status"] == "failed"
    assert e.bodies["build"]["reason"] == "LossError: no dead rows"


def test_an_unfinished_release_is_activated_before_the_build(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, rows: bytes
) -> None:
    e = FakeEngine(rows, refusal="the confirmatory result is does_not_beat_a")
    e.pending = "b" * 64
    _run(monkeypatch, tmp_path / "refused", e)
    assert "activate" not in e.calls
    e = FakeEngine(rows, refusal=None, build_status="gate_failed")
    e.pending = "b" * 64
    _run(monkeypatch, tmp_path / "pending", e)
    assert e.calls[:3] == ["status", "activate", "status"]
    assert e.bodies["activate"] == {"model_hash": "b" * 64}


def test_commit_polls_through_temporary_errors_only(rows: bytes) -> None:
    class Flaky(FakeEngine):
        error: type[nightly.NightlyError] = nightly.TemporaryError

        def call(self, path: str, body: dict[str, Any] | None = None) -> bytes:
            if len(self.calls) < 2:
                self.calls.append(path)
                raise self.error("HTTP 409")
            return super().call(path, body)

    e = Flaky(rows, refusal=None)
    assert nightly.wait_confirmed(e, "c" * 64, sleep=lambda _: None)["state"] == "confirmed"
    e = Flaky(rows, refusal=None)
    e.error = nightly.NightlyError
    with pytest.raises(nightly.NightlyError):
        nightly.wait_confirmed(e, "c" * 64, sleep=lambda _: None)
    assert len(e.calls) == 1


def test_the_switch_is_the_committed_engine_config(tmp_path: Path) -> None:
    f = tmp_path / "wrangler.jsonc"
    for text, on in (("false", False), ("true", True)):
        f.write_text(f'{{\n  "vars": {{\n    "RETRAIN_ENABLED": "{text}"\n  }}\n}}\n')
        assert nightly.switched_on(f) is on
    f.write_text('// "RETRAIN_ENABLED": "true"\n')
    assert not nightly.switched_on(f)
    assert nightly.ENGINE_CONFIG.exists()


def test_engine_refuses_http_and_short_tokens() -> None:
    with pytest.raises(nightly.NightlyError):
        nightly.Engine("http://engine.test", TOKEN)
    with pytest.raises(nightly.NightlyError):
        nightly.Engine("https://engine.test", "short")
