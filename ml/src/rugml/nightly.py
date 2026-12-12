"""`rugml nightly`: the nightly retrain of ADR 012, run by `.github/workflows/nightly-retrain.yml`.

Pull today's export → train → gates and TS parity → record the build → memo → score the validation fold once →
activate. The engine enforces every condition again (`apps/engine/src/retrain`); this job only asks. The bearer token
comes from `RETRAIN_TOKEN`, is sent only to the engine's https URL and is never printed.
"""

import argparse
import json
import os
import re
import subprocess
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from rugml import evaluate, export, golden, losses, train
from rugml.data import run as pull_run
from rugml.gates import check_gates
from rugml.splits import SplitError
from rugml.train import ParityError

REPO = Path(__file__).resolve().parents[3]
ENGINE_CONFIG = REPO / "apps/engine/wrangler.jsonc"
COMMIT_POLLS, COMMIT_WAIT_S = 20, 30
MIN_TOKEN = 32


class NightlyError(RuntimeError):
    pass


class TemporaryError(NightlyError):
    """A timeout, a 5xx answer, or a conflict with the engine's own committer run: the same call may work later."""


def switched_on(config: Path = ENGINE_CONFIG) -> bool:
    """The one switch of ADR 012 §4: a line in the committed engine config, so each change is a public commit."""
    return re.search(r'^\s*"RETRAIN_ENABLED":\s*"true"', config.read_text(), re.MULTILINE) is not None


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would resend the Authorization header to another host."""

    def redirect_request(self, *_: Any, **__: Any) -> None:
        return None


class Engine:
    def __init__(self, base: str, token: str) -> None:
        if not base.startswith("https://"):
            raise NightlyError("ENGINE_URL must be an https URL")
        if len(token) < MIN_TOKEN:
            raise NightlyError("RETRAIN_TOKEN is missing or too short")
        self.base, self.token = base.rstrip("/"), token
        self.opener = urllib.request.build_opener(_NoRedirect)

    def call(self, path: str, body: dict[str, Any] | None = None) -> bytes:
        req = urllib.request.Request(
            f"{self.base}/retrain/{path}",
            data=None if body is None else json.dumps(body, allow_nan=False).encode(),
            headers={
                "authorization": f"Bearer {self.token}",
                "content-type": "application/json",
                "user-agent": "nightly-retrain",
            },
        )
        try:
            with self.opener.open(req, timeout=120) as res:
                return bytes(res.read())
        except urllib.error.HTTPError as e:
            text = e.read()[:500].decode(errors="replace")
            temporary = e.code >= 500 or (e.code == 409 and '"conflict"' in text)
            raise (TemporaryError if temporary else NightlyError)(f"{path}: HTTP {e.code} {text}") from e
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            raise TemporaryError(f"{path}: {type(e).__name__}") from e

    def json(self, path: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
        out = json.loads(self.call(path, body))
        if not isinstance(out, dict):
            raise NightlyError(f"{path}: not a JSON object")
        return out


Command = tuple[Callable[[argparse.ArgumentParser], None], Callable[[argparse.Namespace], int]]


def _step(cmd: Command, argv: list[str]) -> None:
    """Run a rugml command with the same arguments a person would type."""
    p = argparse.ArgumentParser()
    cmd[0](p)
    if cmd[1](p.parse_args(argv)) != 0:
        raise NightlyError(f"step failed: {argv}")


def build(rows: Path, out: Path, trained_at: str, model_id: str) -> dict[str, Any]:
    """The commands of ADR 012 §4. Raises SplitError when no cuts qualify."""
    fitted, loss, model, gold = (out / f for f in ("fitted.json", "loss.json", "model.json", "golden.json"))
    argv = ["--data", str(rows), "--out", str(fitted), "--cut-rule", "cal20pct"]
    argv += ["--validation-pools", "100", "--train-heads", "24"]
    _step((train.add_args, train.run), argv)
    _step(
        (losses.add_args, losses.run),
        ["--data", str(rows), "--fitted", str(fitted), "--head", "24", "--out", str(loss)],
    )
    argv = ["--fitted", str(fitted), "--loss", str(loss), "--model-id", model_id]
    _step((export.add_args, export.run), [*argv, "--trained-at", trained_at, "--out", str(model)])
    _step((golden.add_args, golden.run), ["--model", str(model), "--data", str(rows), "--out", str(gold)])
    out_model: dict[str, Any] = json.loads(model.read_text())
    return out_model


def parity_failures(model_dir: Path) -> list[str]:
    """The TS parity test on this model's golden vectors; the token is not passed to the child process."""
    env = {k: v for k, v in os.environ.items() if k != "RETRAIN_TOKEN"}
    cmd = ["pnpm", "--filter", "@rug-actuary/core", "exec", "vitest", "run", "src/model-parity.test.ts"]
    res = subprocess.run(cmd, cwd=REPO, env={**env, "PARITY_MODEL_DIR": str(model_dir.resolve())}, check=False)
    return [] if res.returncode == 0 else [f"TS parity test failed (exit {res.returncode})"]


def wait_confirmed(engine: Engine, model_hash: str, sleep: Callable[[float], None] = time.sleep) -> dict[str, Any]:
    for _ in range(COMMIT_POLLS):
        try:
            res = engine.json("commit", {"model_hash": model_hash})
            if res.get("state") == "confirmed":
                return res
        except TemporaryError as e:
            print(json.dumps({"commit_retry": str(e)}))
        sleep(COMMIT_WAIT_S)
    raise NightlyError("the RA1|model memo did not confirm in time; rerun the job to resume")


def add_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--out", type=Path, default=Path("artifacts/nightly"))


def run(args: argparse.Namespace) -> int:
    if not switched_on():
        print(json.dumps({"skipped": "RETRAIN_ENABLED is not true in apps/engine/wrangler.jsonc"}))
        return 0
    engine = Engine(os.environ.get("ENGINE_URL", ""), os.environ.get("RETRAIN_TOKEN", ""))
    status = engine.json("status")
    if not status["build_allowed"]:
        print(json.dumps({"skipped": "the engine does not allow builds yet (RETRAIN_ENABLED, analysis time)"}))
        return 0
    if status["pending_release"] is not None and status["release_refusal"] is None:
        # An earlier night stopped between its memo and its activation; the no-fork rule blocks new memos until then.
        print(json.dumps(engine.json("activate", {"model_hash": status["pending_release"]})))
        status = engine.json("status")
    date, meta = str(status["date"]), status["export"]
    if meta is None:
        raise NightlyError(f"no dataset export for {date}: no build today (ADR 012 §4)")

    out: Path = args.out / date
    out.mkdir(parents=True, exist_ok=True)
    src, manifest = out / f"{date}.jsonl.gz", out / f"{date}.manifest.json"
    src.write_bytes(engine.call(f"dataset/{date}.jsonl.gz"))
    manifest.write_bytes(engine.call(f"dataset/{date}.manifest.json"))
    pull_run(argparse.Namespace(src=src, r2_key=None, bucket=None, manifest=manifest, out=out / "data"))
    rows = out / "data" / "rows-forward.jsonl"

    # The export time, not the run time: a rerun on the same export gives the same hash.
    trained_at = datetime.fromtimestamp(int(meta["created_at"]), UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    try:
        model = build(rows, out, trained_at, f"N-{date}")
    except (ValueError, ParityError) as e:  # deterministic on this export: no cuts, no losses, a parity mismatch
        kind = "no_split" if isinstance(e, SplitError) else "failed"
        reason = f"{type(e).__name__}: {e}"[:500]
        body = {"status": kind, "export_sha256": meta["sha256_jsonl"], "reason": reason}
        print(json.dumps(engine.json("build", body)))
        return 0
    failures = [f[:500] for f in check_gates(model)] + parity_failures(out)
    body = {"status": "built", "export_sha256": meta["sha256_jsonl"], "failures": failures, "model": model}
    recorded = engine.json("build", body)
    print(json.dumps(recorded))
    if recorded["status"] != "passed":
        return 0  # a failed gate is a normal, published outcome
    if status["release_refusal"] is not None:
        print(json.dumps({"not_released": status["release_refusal"]}))
        return 0

    h = str(model["model_hash"])
    if status["active_model_hash"] == h:
        print(json.dumps({"already_active": h}))
        return 0
    memo = wait_confirmed(engine, h)
    report = out / "report.json"
    argv = ["--model", str(out / "model.json"), "--data", str(rows), "--out", str(report)]
    argv += ["--ledger", str(out / "ledger.json"), "--model-memo-sig", str(memo["txSig"])]
    _step((evaluate.add_args, evaluate.run), [*argv, "--model-memo-block-time", str(memo["blockTime"])])
    try:
        engine.json("validation", {"model_hash": h, "report": json.loads(report.read_text())})
    except NightlyError as e:
        if "already_scored" not in str(e):  # a resumed run: the first score stands
            raise
    print(json.dumps(engine.json("activate", {"model_hash": h})))
    return 0
