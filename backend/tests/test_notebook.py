"""The duck's notebook through the API: what opens a concept, what fixes it,
weakest-first order, re-built maps, and owner checks.

Explanations and quiz attempts saved in the same second would tie, so each
step stamps its new rows a minute after the last (`tick`)."""

from datetime import datetime, timedelta

import pytest
from sqlalchemy import select, update

from app.ai import MockModelClient
from app.explain.router import compare_limiter
from app.main import app
from app.maps.router import model_client
from app.models import Explanation, ExplanationFlag, QuizAttempt
from tests.test_maps import (
    CACHE_TEXT,
    WRITE_TEXT,
    cite,
    course_with_notes,
    sign_up,
    two_node_map,
)

CACHE_QUOTE = "stores recently used data close to the processor"
WRITE_QUOTE = "write every store to memory immediately"
EXPLANATION = (
    "A cache stores recently used data close to the processor. "
    "Write-through only writes to the cache and updates memory later."
)
WRONG_WORDS = "Write-through only writes to the cache and updates memory later"


@pytest.fixture
def uploads(tmp_path, monkeypatch):
    monkeypatch.setenv("UPLOAD_DIR", str(tmp_path))
    return tmp_path


@pytest.fixture
def model(client):
    mock = MockModelClient()
    app.dependency_overrides[model_client] = lambda: mock
    compare_limiter._failures.clear()
    return mock


def make_tick(db_factory):
    """Call after each step: stamps the rows saved since the last call one
    minute after the previous step."""
    state = {"now": datetime(2026, 11, 27, 9, 0), "seen": {Explanation: 0, QuizAttempt: 0}}

    def _tick():
        state["now"] += timedelta(minutes=1)
        db = db_factory()
        for table, seen in state["seen"].items():
            db.execute(update(table).where(table.id > seen).values(created_at=state["now"]))
            state["seen"][table] = max([seen, *db.scalars(select(table.id))])
        db.commit()
        db.close()

    return _tick


@pytest.fixture
def tick(db_factory):
    return make_tick(db_factory)


def flag(node_id, status, citation=None, student_quote=None):
    return {"node_id": node_id, "status": status, "reason": f"{node_id} is {status}.",
            "citation": citation, "student_quote": student_quote, "confidence": 0.9}


def red(node="n2", pid=None):
    return flag(node, "incorrect", cite(pid, WRITE_QUOTE), WRONG_WORDS)


def gray(node="n1", pid=None):
    return flag(node, "missing", cite(pid, CACHE_QUOTE))


def setup(client, model, email="ana@example.edu"):
    """A student with a two-node map (n1 Cache, n2 Write-through)."""
    sign_up(client, email)
    cid, (p_cache, p_write) = course_with_notes(client, CACHE_TEXT, WRITE_TEXT)
    model.responses.append(two_node_map(p_cache, p_write))
    r = client.post(f"/api/courses/{cid}/maps")
    assert r.status_code == 201, r.text
    return cid, r.json()["id"], p_cache, p_write


def compare(client, model, map_id, *flags):
    model.responses.append({"flags": list(flags)})
    r = client.post(f"/api/maps/{map_id}/explanations",
                    json={"topic": ["n1", "n2"], "text": EXPLANATION})
    assert r.status_code == 201, r.text
    return r.json()


def quiz(client, model, map_id, p_cache, p_write, answers):
    """A quiz on n2: question 0 tests n2 (answer 1), question 1 tests n1 (answer 2)."""
    model.responses.append({"questions": [
        {"node_id": "n2", "question": "What?", "choices": ["A", "B", "C"], "answer_index": 1,
         "explanation": "The notes say so.", "citation": cite(p_write, WRITE_QUOTE)},
        {"node_id": "n1", "question": "Where?", "choices": ["A", "B", "C"], "answer_index": 2,
         "explanation": "The notes say so.", "citation": cite(p_cache, CACHE_QUOTE)},
    ]})
    r = client.post(f"/api/maps/{map_id}/nodes/n2/quiz")
    assert r.status_code == 201, r.text
    r = client.post(f"/api/quizzes/{r.json()['id']}/attempts", json={"answers": answers})
    assert r.status_code == 201, r.text


def notebook(client, cid):
    r = client.get(f"/api/courses/{cid}/notebook")
    assert r.status_code == 200, r.text
    return r.json()


def test_new_course_has_an_empty_notebook(client, uploads, model):
    cid, *_ = setup(client, model)
    assert notebook(client, cid) == {
        "course_id": cid, "open_count": 0, "fixed_count": 0,
        "concept_count": 2, "correct_count": 0, "open": [], "fixed": [],
    }


def test_red_and_gray_concepts_open_with_their_passage_red_first(client, uploads, model, tick):
    cid, map_id, p_cache, p_write = setup(client, model)
    explanation = compare(client, model, map_id, gray(pid=p_cache), red(pid=p_write))
    tick()

    book = notebook(client, cid)
    assert (book["open_count"], book["fixed_count"]) == (2, 0)
    first, second = book["open"]
    assert first["label"] == "Write-through" and first["color"] == "red"
    assert first == {
        "map_id": map_id, "node_id": "n2", "label": "Write-through", "color": "red",
        "reason": "n2 is incorrect.",
        "citation": {"passage_id": p_write, "location": "notes1.txt", "quote": WRITE_QUOTE},
        "student_quote": WRONG_WORDS, "explanation_id": explanation["id"],
        "opened_at": first["opened_at"], "times_red": 1, "times_gray": 0, "quiz_misses": 0,
    }
    assert second["label"] == "Cache" and second["color"] == "gray"
    assert second["citation"]["passage_id"] == p_cache


def test_green_and_not_covered_flags_do_not_open_anything(client, uploads, model, tick):
    cid, map_id, p_cache, _ = setup(client, model)
    compare(client, model, map_id,
            flag("n1", "correct", cite(p_cache, CACHE_QUOTE), "A cache stores recently used data"),
            flag("n2", "not_covered"))
    tick()
    book = notebook(client, cid)
    assert book["open"] == [] and book["fixed"] == []


def test_quiz_fixes_only_the_concepts_answered_right(client, uploads, model, tick):
    cid, map_id, p_cache, p_write = setup(client, model)
    compare(client, model, map_id, gray(pid=p_cache), red(pid=p_write))
    tick()
    quiz(client, model, map_id, p_cache, p_write, answers=[1, 0])  # n2 right, n1 wrong
    tick()

    book = notebook(client, cid)
    assert [i["label"] for i in book["open"]] == ["Cache"]
    assert book["open"][0]["quiz_misses"] == 1
    assert [(i["label"], i["node_id"]) for i in book["fixed"]] == [("Write-through", "n2")]


def test_a_fixed_concept_opens_again_when_it_is_wrong_again(client, uploads, model, tick):
    cid, map_id, p_cache, p_write = setup(client, model)
    compare(client, model, map_id, red(pid=p_write))
    tick()
    quiz(client, model, map_id, p_cache, p_write, answers=[1, 2])  # all right
    tick()
    assert notebook(client, cid)["open_count"] == 0

    compare(client, model, map_id, red(pid=p_write))
    tick()
    book = notebook(client, cid)
    assert book["fixed"] == []
    (item,) = book["open"]
    assert item["label"] == "Write-through" and item["times_red"] == 2


def test_a_later_green_flag_fixes_a_concept(client, uploads, model, tick):
    cid, map_id, p_cache, _ = setup(client, model)
    compare(client, model, map_id, gray(pid=p_cache))
    tick()
    compare(client, model, map_id,
            flag("n1", "correct", cite(p_cache, CACHE_QUOTE), "A cache stores recently used data"))
    tick()
    book = notebook(client, cid)
    assert book["open"] == [] and [i["label"] for i in book["fixed"]] == ["Cache"]


def test_weaker_concepts_come_first(client, uploads, model, tick):
    cid, map_id, p_cache, p_write = setup(client, model)
    compare(client, model, map_id, gray(pid=p_cache))
    tick()
    compare(client, model, map_id, gray(pid=p_cache), gray("n2", p_write))
    tick()
    # Both gray; Cache was flagged twice, so it is weaker.
    assert [i["label"] for i in notebook(client, cid)["open"]] == ["Cache", "Write-through"]


def test_disputed_flags_are_left_out(client, uploads, model, tick, db_factory):
    cid, map_id, _, p_write = setup(client, model)
    compare(client, model, map_id, red(pid=p_write))
    tick()
    db = db_factory()
    db.execute(update(ExplanationFlag).values(disputed_at=datetime(2026, 11, 27, 10, 0)))
    db.commit()
    db.close()
    assert notebook(client, cid)["open"] == []


def test_items_follow_the_concept_to_a_rebuilt_map(client, uploads, model, tick):
    cid, map_id, p_cache, p_write = setup(client, model)
    compare(client, model, map_id, red(pid=p_write))
    tick()
    # Rebuild: a new map with the concepts in the other order (Write-through is n1 now).
    model.responses.append(two_node_map(p_cache, p_write, node_ids=("n2", "n1")))
    new_map = client.post(f"/api/courses/{cid}/maps").json()["id"]
    assert new_map != map_id

    (item,) = notebook(client, cid)["open"]
    assert (item["map_id"], item["label"]) == (new_map, "Write-through")
    nodes = {n["id"]: n["label"] for n in client.get(f"/api/maps/{new_map}").json()["nodes"]}
    assert nodes[item["node_id"]] == "Write-through"


def progress(client, cid):
    book = notebook(client, cid)
    return book["correct_count"], book["concept_count"]


def test_progress_counts_green_flags_that_never_opened(client, uploads, model, tick):
    cid, map_id, p_cache, _ = setup(client, model)
    compare(client, model, map_id,
            flag("n1", "correct", cite(p_cache, CACHE_QUOTE), "A cache stores recently used data"),
            flag("n2", "not_covered"))
    tick()
    # Cache never entered the notebook, but it is right on the newest map.
    assert progress(client, cid) == (1, 2)
    assert notebook(client, cid)["fixed"] == []


def test_progress_follows_quizzes_and_reopened_concepts(client, uploads, model, tick):
    cid, map_id, p_cache, p_write = setup(client, model)
    compare(client, model, map_id, gray(pid=p_cache), red(pid=p_write))
    tick()
    assert progress(client, cid) == (0, 2)
    quiz(client, model, map_id, p_cache, p_write, answers=[1, 0])  # n2 right, n1 wrong
    tick()
    assert progress(client, cid) == (1, 2)
    quiz(client, model, map_id, p_cache, p_write, answers=[1, 2])  # all right
    tick()
    assert progress(client, cid) == (2, 2)
    compare(client, model, map_id, red(pid=p_write))
    tick()
    assert progress(client, cid) == (1, 2)


def test_progress_counts_against_the_newest_map(client, uploads, model, tick):
    cid, map_id, p_cache, p_write = setup(client, model)
    compare(client, model, map_id,
            flag("n1", "correct", cite(p_cache, CACHE_QUOTE), "A cache stores recently used data"))
    tick()
    model.responses.append(two_node_map(p_cache, p_write, node_ids=("n2", "n1")))
    assert client.post(f"/api/courses/{cid}/maps").status_code == 201
    # Matched by label, so Cache stays right on the rebuilt map.
    assert progress(client, cid) == (1, 2)


def test_other_students_course_is_404(client, uploads, model, tick):
    cid, map_id, _, p_write = setup(client, model)
    compare(client, model, map_id, red(pid=p_write))
    sign_up(client, "bo@example.edu")
    assert client.get(f"/api/courses/{cid}/notebook").status_code == 404
    assert client.get("/api/courses/99999/notebook").status_code == 404


def test_signed_out_is_401(client):
    assert client.get("/api/courses/1/notebook").status_code == 401
