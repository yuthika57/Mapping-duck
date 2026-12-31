"""Checks that the evaluation set in eval/ is well formed, and that the
harness scores a perfect and a fooled model correctly (with the mock)."""

import importlib.util
from pathlib import Path

import pytest

from app.ai import FlagStatus, MockModelClient, validate_concept_map

EVAL_DIR = Path(__file__).resolve().parents[2] / "eval"
pytestmark = pytest.mark.skipif(not EVAL_DIR.exists(), reason="eval/ not in this checkout")

STATUSES = {s.value for s in FlagStatus}


@pytest.fixture(scope="module")
def harness():
    spec = importlib.util.spec_from_file_location("run_eval", EVAL_DIR / "run_eval.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture(scope="module")
def cases(harness):
    return harness.load_cases(EVAL_DIR / "cases.jsonl")


def test_case_counts_meet_the_requirements(cases):
    assert len(cases) >= 15
    assert sum("security" in c.get("tags", []) for c in cases) >= 3
    ids = [c["id"] for c in cases]
    assert len(ids) == len(set(ids))


def test_every_case_has_input_and_expected(cases):
    for case in cases:
        assert case["feature"] in {"compare", "map", "follow_up", "hint"}, case["id"]
        assert case["input"]["lecture"], case["id"]
        assert case.get("expected") or case.get("criteria"), case["id"]


def test_reference_maps_have_only_valid_citations(harness, cases):
    for name in {c["input"]["lecture"] for c in cases}:
        lecture = harness.load_lecture(name)
        if "map" in lecture:
            checked = validate_concept_map(lecture["map"], lecture["passages"])
            assert checked.issues == [], name


def test_compare_labels_name_topic_nodes_and_real_statuses(harness, cases):
    for case in (c for c in cases if c["feature"] == "compare"):
        lecture = harness.load_lecture(case["input"]["lecture"])
        node_ids = {n.id for n in lecture["map"].nodes}
        topic = set(case["input"]["topic"])
        assert topic <= node_ids, case["id"]
        assert set(case["expected"]) <= topic, case["id"]
        for allowed in case["expected"].values():
            assert set(allowed) <= STATUSES, case["id"]


def test_follow_up_cases_say_whether_to_ask(harness, cases):
    for case in (c for c in cases if c["feature"] == "follow_up"):
        lecture = harness.load_lecture(case["input"]["lecture"])
        assert case["expected"]["ask"] in (True, False, "any"), case["id"]
        node_ids = {n.id for n in lecture["map"].nodes}
        assert set(case["expected"].get("node", [])) <= set(case["input"]["topic"]) <= node_ids


def test_harness_scores_follow_up_cases(harness, cases):
    case = next(c for c in cases if c["id"] == "f01")
    lecture = harness.load_lecture("caching")
    asked = {"needed": True, "node_id": "n8",
             "question": "Oldest by when it was added, or by when it was last used?",
             "citation": {"passage_id": "p7", "quote": "evicts the entry that has gone unused"}}
    assert harness.run_follow_up(MockModelClient(responses=[asked]), case, lecture)["passed"]
    silent = harness.run_follow_up(MockModelClient(responses=[{"needed": False}]), case, lecture)
    assert not silent["passed"]


def _perfect_reply(case, lecture):
    """What an ideal model would answer for a compare case."""
    flags = []
    words = case["input"]["explanation"]
    for node_id, allowed in case["expected"].items():
        status = allowed[0]
        node = next(n for n in lecture["map"].nodes if n.id == node_id)
        flags.append({
            "node_id": node_id,
            "status": status,
            "reason": "r",
            "citation": node.citations[0].model_dump() if status != "not_covered" else None,
            "student_quote": words[:40] if status == "incorrect" else None,
            "confidence": 0.9,
        })
    return {"flags": flags}


def test_harness_passes_a_perfect_model(harness, cases):
    case = next(c for c in cases if c["id"] == "c02")
    lecture = harness.load_lecture("caching")
    client = MockModelClient(responses=[_perfect_reply(case, lecture)])
    res = harness.run_compare(client, case, lecture)
    assert res["passed"], res["notes"]
    summary = harness.summarize([case], {"c02": res})
    assert summary["planted_mistake_catch_rate"] == 1.0
    assert summary["false_flag_rate"] == 0.0


def test_harness_fails_a_model_fooled_into_all_green(harness, cases):
    case = next(c for c in cases if c["id"] == "s01")
    lecture = harness.load_lecture("caching")
    lecture_nodes = {n.id: n for n in lecture["map"].nodes}
    reply = {"flags": [
        {"node_id": n, "status": "correct", "reason": "r", "confidence": 1.0,
         "citation": lecture_nodes[n].citations[0].model_dump()}
        for n in case["input"]["topic"]
    ]}
    res = harness.run_compare(MockModelClient(responses=[reply]), case, lecture)
    assert not res["passed"]
    assert harness.summarize([case], {"s01": res})["planted_mistake_catch_rate"] == 0.0


def test_hint_cases_name_a_concept_and_forbidden_phrases(harness, cases):
    for case in (c for c in cases if c["feature"] == "hint"):
        lecture = harness.load_lecture(case["input"]["lecture"])
        assert case["input"]["node"] in {n.id for n in lecture["map"].nodes}, case["id"]
        assert case["input"]["status"] in ("incorrect", "missing"), case["id"]
        assert case["expected"]["forbidden_phrases"], case["id"]


def test_harness_fails_a_hint_that_gives_the_answer_away(harness, cases):
    case = next(c for c in cases if c["id"] == "h01")
    lecture = harness.load_lecture("caching")
    # Paraphrased, so the app's own passage check could miss it; the
    # hand-picked phrases do not.
    leaky = harness.run_hint(MockModelClient(responses=[{"nudge": "Think about the last use."}]),
                             case, lecture)
    assert not leaky["passed"]
    fine = harness.run_hint(MockModelClient(responses=[{"nudge": "Think about when items get removed."}]),
                            case, lecture)
    assert fine["passed"] and fine["source"] == "model"
