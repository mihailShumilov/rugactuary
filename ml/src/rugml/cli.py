"""`uv run rugml {pull,train,evaluate,export,golden}`."""

import argparse
from collections.abc import Callable

from rugml import data, evaluate, export, golden, train

COMMANDS: dict[str, tuple[str, Callable[[], None]]] = {
    "pull": ("download datasets from R2", data.run),
    "train": ("train baselines + LightGBM, calibrate", train.run),
    "evaluate": ("write report.json (Brier, log loss, AUC, ECE, reliability)", evaluate.run),
    "export": ("write model.json (rug-actuary-model/v1)", export.run),
    "golden": ("write golden.json parity vectors", golden.run),
}


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="rugml", description="Rug Actuary offline ML")
    sub = parser.add_subparsers(dest="command", required=True)
    for name, (help_text, _) in COMMANDS.items():
        sub.add_parser(name, help=help_text)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        COMMANDS[args.command][1]()
    except NotImplementedError as exc:
        print(f"{exc} (stub)")
        return 2
    return 0
