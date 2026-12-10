"""`uv run rugml {pull,synth,train,losses,export,golden,gate,evaluate}`."""

import argparse
from collections.abc import Callable

from rugml import data, evaluate, export, gates, golden, losses, synth_cli, train

Command = tuple[str, Callable[[argparse.ArgumentParser], None], Callable[[argparse.Namespace], int]]

COMMANDS: dict[str, Command] = {
    "pull": ("download datasets from R2", data.add_args, data.run),
    "synth": ("write synthetic rows with a known signal (tests and fixtures only)", synth_cli.add_args, synth_cli.run),
    "train": ("fit baseline A, baseline B and LightGBM per head, calibrate → fitted.json", train.add_args, train.run),
    "losses": ("estimate LGD, LGD_p90 and survivor loss on the train fold", losses.add_args, losses.run),
    "export": ("write model.json (rug-actuary-model/v1) with model_hash", export.add_args, export.run),
    "golden": ("write golden.json parity vectors", golden.add_args, golden.run),
    "gate": ("check a model.json against the ADR 011 release gates (exit 1 on failure)", gates.add_args, gates.run),
    "evaluate": ("score the validation fold once per model hash → report.json", evaluate.add_args, evaluate.run),
}


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="rugml", description="Rug Actuary offline ML")
    sub = parser.add_subparsers(dest="command", required=True)
    for name, (help_text, add_args, _) in COMMANDS.items():
        add_args(sub.add_parser(name, help=help_text))
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return COMMANDS[args.command][2](args)
    except NotImplementedError as exc:
        print(f"{exc} (stub)")
        return 2
