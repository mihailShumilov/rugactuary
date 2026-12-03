import json
import math
from pathlib import Path

import pytest

from rugml.jcs import JcsError, canonicalize, loads_js, model_hash, sha256_hex

CORE_FIXTURES = Path(__file__).resolve().parents[2] / "packages" / "core" / "fixtures"


def test_matches_core_on_every_vector() -> None:
    """jcs-vectors.json is written by core's canonicalize (packages/core/scripts/gen-jcs-vectors.ts)."""
    data = json.loads((CORE_FIXTURES / "jcs-vectors.json").read_text())
    assert len(data["vectors"]) > 700
    for v in data["vectors"]:
        c = canonicalize(loads_js(v["input"]))
        assert c == v["canonical"], v["input"][:120]
        assert sha256_hex(c) == v["sha256"]


def test_es_number_forms() -> None:
    cases = {1.0: "1", -0.0: "0", 1e21: "1e+21", 1e20: "100000000000000000000", 1e-7: "1e-7", 1e-6: "0.000001"}
    for x, s in cases.items():
        assert canonicalize(x) == s
    assert canonicalize(0.1 + 0.2) == "0.30000000000000004"
    assert canonicalize(5e-324) == "5e-324"


def test_rejects_non_json() -> None:
    for bad in (math.nan, math.inf, {1: 2}, 2**60, object()):
        with pytest.raises(JcsError):
            canonicalize(bad)


def test_model_hash_ignores_its_own_field() -> None:
    body = {"b": 1, "a": [0.5]}
    assert model_hash({**body, "model_hash": "x"}) == model_hash(body) == sha256_hex('{"a":[0.5],"b":1}')
