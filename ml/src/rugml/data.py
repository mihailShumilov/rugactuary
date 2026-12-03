"""rugml pull — stub (BUILD_SPEC §7.5): downloads `datasets/F1/L1/*.jsonl.gz` from R2 once forward rows resolve."""

import argparse


def add_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--out", default="data", help="local dataset directory (gitignored)")


def run(args: argparse.Namespace) -> int:
    raise NotImplementedError("rugml pull is not implemented yet")
