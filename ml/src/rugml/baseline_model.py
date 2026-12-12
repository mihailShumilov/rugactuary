"""`rugml baseline-model`: the frozen baseline A of a trained model, as a `rates` model (protocol P1 §9, ADR 012 §3).

Nothing is fitted. The rates, losses and training time are copied from the source model, so the output is a pure
function of that file and its hash can be published before the confirmatory result is known.
"""

import argparse
import json
from pathlib import Path
from typing import Any

from rugml import MODEL_FORMAT
from rugml.export import write_model
from rugml.infer import load_model
from rugml.jcs import canonicalize, model_hash


def build_baseline_model(source: dict[str, Any]) -> dict[str, Any]:
    if source["kind"] == "rates":
        raise ValueError("the source is already a rates model")
    model_id = f"{source['model_id']}-A"
    card = source["card"]
    body: dict[str, Any] = {
        "format": MODEL_FORMAT,
        "model_id": model_id,
        "kind": "rates",
        "feature_version": source["feature_version"],
        "label_version": source["label_version"],
        "features": [],
        "rates": source["baseline_a"]["rates"],
        "loss_head": source["loss_head"],
        "lgd": source["lgd"],
        "lgd_p90": source["lgd_p90"],
        "survivor_loss": source["survivor_loss"],
        **({"allow_small_head_cells": True} if source.get("allow_small_head_cells") else {}),
        "trained_at": source["trained_at"],
        "card": {
            "model_id": model_id,
            "kind": "rates",
            "source_model_hash": source["model_hash"],
            "note": "Frozen baseline A and losses of the source model, copied; nothing was fitted (P1 §9, ADR 012 §3)",
            "placeholder_heads": card.get("placeholder_heads", {}),
            "data": card["data"],
            "splits": card["splits"],
            "losses": card["losses"],
        },
    }
    canonicalize(body)
    return {**body, "model_hash": model_hash(body)}


def add_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--source", type=Path, required=True, help="model.json of the trained model")
    p.add_argument("--out", type=Path, required=True)


def run(args: argparse.Namespace) -> int:
    model = build_baseline_model(load_model(args.source))
    write_model(model, args.out)
    print(json.dumps({"out": str(args.out), "model_hash": model["model_hash"]}))
    return 0
