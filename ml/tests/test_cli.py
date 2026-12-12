import pytest

from rugml import FEATURE_VERSION, LABEL_VERSION
from rugml.cli import COMMANDS, build_parser, main


def test_versions_are_pre_registered() -> None:
    assert (FEATURE_VERSION, LABEL_VERSION) == ("F1", "L1")


def test_cli_commands() -> None:
    assert list(COMMANDS) == [
        "pull",
        "synth",
        "train",
        "losses",
        "export",
        "baseline-model",
        "golden",
        "gate",
        "evaluate",
        "nightly",
    ]
    assert build_parser().parse_args(["train", "--data", "x", "--out", "y"]).command == "train"


def test_pull_needs_a_source(capsys: pytest.CaptureFixture[str]) -> None:
    with pytest.raises(SystemExit):
        main(["pull"])
    assert "--src" in capsys.readouterr().err
