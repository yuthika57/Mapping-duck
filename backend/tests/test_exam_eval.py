"""Evaluation summaries separate failed model calls from returned judgments."""

import importlib.util
import json
from pathlib import Path

import pytest

from app.ai import MockModelClient, ModelUnavailableError

EVAL_DIR = Path(__file__).resolve().parents[2] / "eval"
pytestmark = pytest.mark.skipif(not EVAL_DIR.exists(), reason="eval/ not in this checkout")


@pytest.fixture(scope="module")
def harness():
    spec = importlib.util.spec_from_file_location("run_exam", EVAL_DIR / "run_exam.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize("mock", [False, True])
def test_report_distinguishes_provider_outage_from_mock_contract_success(
    harness, monkeypatch, tmp_path, mock,
):
    # Two repeats also check that planned counts include every attempted run.
    unavailable = MockModelClient(responses=[ModelUnavailableError("offline") for _ in range(12)])
    monkeypatch.setenv("MODEL_PROVIDER", "gemini")
    monkeypatch.setattr(harness, "get_model_client", lambda _: unavailable)
    output = tmp_path / "report.json"
    argv = ["run_exam.py", "--out", str(output), "--repeats", "2"]
    if mock:
        argv.append("--mock")
    monkeypatch.setattr(harness.sys, "argv", argv)

    assert harness.main() == (0 if mock else 1)
    report = json.loads(output.read_text())
    summary = report["summary"]
    assert summary["runs"] == 16
    assert summary["planned_criteria"] == 48
    assert summary["evaluated_criteria"] == (48 if mock else 0)
    assert summary["criterion_agreement"] == ("48/48" if mock else "0/0")
    assert summary["criterion_agreement_scope"] == "returned_validated_results_only"
    assert summary["model_error_runs"] == (0 if mock else 12)
    assert summary["expected_input_refusals"] == 4
    assert summary["passed"] == (16 if mock else 4)
    # An unavailable provider never supplies judgments to score as abstentions.
    assert summary["abstentions"] == 0
    assert len(unavailable.calls) == (0 if mock else 12)
    assert report["verification_kind"] == ("mock_contract_only" if mock else "live_model")
    if not mock:
        errors = [row for row in report["results"] if not row["passed"]]
        assert len(errors) == 12
        assert all(row["error_type"] == "ModelUnavailableError" for row in errors)
