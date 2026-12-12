import json
from pathlib import Path

import pytest

from rugml.baseline_model import build_baseline_model
from rugml.infer import load_model, rate_for

DATA = Path(__file__).resolve().parents[2] / "docs/decisions/data"


def test_m1_baseline_model_is_the_published_file() -> None:
    """Its hash is published in ADR 012 before the confirmatory result; it must not depend on when it is built."""
    m1 = load_model(DATA / "m1/model.json")
    built = build_baseline_model(m1)
    assert built == json.loads((DATA / "m1-a/model.json").read_text())
    load_model(DATA / "m1-a/model.json")  # the hash verifies
    for h in (24, 72, 168):
        for dex in ("pumpswap", "meteora-damm-v2"):
            for offset in (1, 6, 24, 72):
                want = rate_for(m1["baseline_a"]["rates"], h, dex, offset)
                assert rate_for(built["rates"], h, dex, offset) == want
    assert [built[k] for k in ("lgd", "lgd_p90", "survivor_loss")] == [
        m1[k] for k in ("lgd", "lgd_p90", "survivor_loss")
    ]


def test_a_rates_source_is_refused() -> None:
    with pytest.raises(ValueError, match="already a rates model"):
        build_baseline_model(load_model(DATA / "m0.1/model.json"))
