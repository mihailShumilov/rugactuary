import pytest

from rugml import FEATURE_VERSION, LABEL_VERSION
from rugml.cli import COMMANDS, build_parser, main


def test_versions_are_pre_registered() -> None:
    assert (FEATURE_VERSION, LABEL_VERSION) == ("F1", "L1")


def test_cli_commands() -> None:
    assert list(COMMANDS) == ["pull", "train", "evaluate", "export", "golden"]
    assert build_parser().parse_args(["train"]).command == "train"


def test_stub_returns_2(capsys: pytest.CaptureFixture[str]) -> None:
    assert main(["export"]) == 2
    assert "not implemented" in capsys.readouterr().out
