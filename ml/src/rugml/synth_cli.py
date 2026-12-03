"""`rugml synth`: synthetic rows (see synth.py)."""

import argparse
import json
from pathlib import Path

from rugml import SEED
from rugml.dataset import write_rows
from rugml.synth import generate


def add_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--pools", type=int, default=1500)
    p.add_argument("--days", type=int, default=40)
    p.add_argument("--seed", type=int, default=SEED)


def run(args: argparse.Namespace) -> int:
    rows = generate(n_pools=args.pools, days=args.days, seed=args.seed)
    write_rows(rows, args.out)
    print(json.dumps({"out": str(args.out), "rows": len(rows)}))
    return 0
