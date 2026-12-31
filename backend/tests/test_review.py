"""Weak-topic review through the API: the queue follows the notebook, offers
a saved quiz to retake when there is one not yet passed, skips concepts that
are not on the newest map, and never calls the model."""

import pytest

from app.ai import MockModelClient
from app.explain.router import compare_limiter
from app.main import app
from app.maps.router import model_client
from tests.test_maps import cite, two_node_map
from tests.test_notebook import (
    CACHE_QUOTE,
    WRITE_QUOTE,
    compare,
    gray,
    make_tick,
    red,
    setup,
    sign_up,
)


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


@pytest.fixture
def tick(db_factory):
    return make_tick(db_factory)


def review(client, cid):
    r = client.get(f"/api/courses/{cid}/review")
    assert r.status_code == 200, r.text
    return r.json()


def write_quiz(client, model, map_id, p_cache, p_write):
    """A quiz on n2: question 0 tests n2 (answer 1), question 1 tests n1 (answer 2)."""
    model.responses.append({"questions": [
        {"node_id": "n2", "question": "What?", "choices": ["A", "B", "C"], "answer_index": 1,
         "explanation": "The notes say so.", "citation": cite(p_write, WRITE_QUOTE)},
        {"node_id": "n1", "question": "Where?", "choices": ["A", "B", "C"], "answer_index": 2,
         "explanation": "The notes say so.", "citation": cite(p_cache, CACHE_QUOTE)},
    ]})
    r = client.post(f"/api/maps/{map_id}/nodes/n2/quiz")
    assert r.status_code == 201, r.text
    return r.json()["id"]


def attempt(client, quiz_id, answers):
    r = client.post(f"/api/quizzes/{quiz_id}/attempts", json={"answers": answers})
    assert r.status_code == 201, r.text


def test_empty_notebook_gives_an_empty_review(client, uploads, model):
    cid, *_ = setup(client, model)
    assert review(client, cid) == {
        "course_id": cid, "open_count": 0, "skipped_count": 0, "items": [],
    }


def test_queue_is_the_open_concepts_weakest_first(client, uploads, model, tick):
    cid, map_id, p_cache, p_write = setup(client, model)
    compare(client, model, map_id, gray(pid=p_cache), red(pid=p_write))
    tick()

    data = review(client, cid)
    assert (data["open_count"], data["skipped_count"]) == (2, 0)
    assert [(i["label"], i["color"], i["map_id"]) for i in data["items"]] == [
        ("Write-through", "red", map_id), ("Cache", "gray", map_id),
    ]
    assert [i["quiz_id"] for i in data["items"]] == [None, None]  # write new quizzes
    assert data["items"][0]["times_red"] == 1


def test_a_saved_quiz_not_yet_passed_is_offered_to_retake(client, uploads, model, tick):
    cid, map_id, p_cache, p_write = setup(client, model)
    compare(client, model, map_id, red(pid=p_write))
    tick()
    quiz_id = write_quiz(client, model, map_id, p_cache, p_write)
    attempt(client, quiz_id, [0, 2])  # n2 wrong: still open
    tick()

    (item,) = review(client, cid)["items"]
    assert (item["node_id"], item["quiz_id"], item["quiz_misses"]) == ("n2", quiz_id, 1)


def test_an_unattempted_quiz_is_offered_too(client, uploads, model, tick):
    cid, map_id, p_cache, p_write = setup(client, model)
    compare(client, model, map_id, red(pid=p_write))
    tick()
    quiz_id = write_quiz(client, model, map_id, p_cache, p_write)
    assert review(client, cid)["items"][0]["quiz_id"] == quiz_id


def test_a_passed_quiz_is_not_offered_again(client, uploads, model, tick):
    cid, map_id, p_cache, p_write = setup(client, model)
    compare(client, model, map_id, red(pid=p_write))
    tick()
    quiz_id = write_quiz(client, model, map_id, p_cache, p_write)
    attempt(client, quiz_id, [1, 2])  # all right: fixed
    tick()
    assert review(client, cid)["items"] == []

    compare(client, model, map_id, red(pid=p_write))  # wrong again: back in the queue
    tick()
    (item,) = review(client, cid)["items"]
    assert (item["node_id"], item["quiz_id"]) == ("n2", None)


def test_concepts_not_on_the_newest_map_are_skipped(client, uploads, model, tick):
    cid, map_id, p_cache, p_write = setup(client, model)
    compare(client, model, map_id, gray(pid=p_cache), red(pid=p_write))
    tick()
    # Rebuild with Cache only: Write-through is still open but has no node to quiz on.
    one_node = two_node_map(p_cache, p_write)
    one_node["nodes"] = one_node["nodes"][:1]
    one_node["edges"] = []
    model.responses.append(one_node)
    r = client.post(f"/api/courses/{cid}/maps")
    assert r.status_code == 201, r.text
    new_map = r.json()["id"]

    data = review(client, cid)
    assert (data["open_count"], data["skipped_count"]) == (2, 1)
    (item,) = data["items"]
    assert (item["label"], item["map_id"]) == ("Cache", new_map)


def test_review_makes_no_model_call(client, uploads, model, tick):
    cid, map_id, _, p_write = setup(client, model)
    compare(client, model, map_id, red(pid=p_write))
    tick()
    calls = len(model.calls)
    review(client, cid)
    assert len(model.calls) == calls


def test_other_students_course_is_404(client, uploads, model):
    cid, *_ = setup(client, model)
    sign_up(client, "bo@example.edu")
    assert client.get(f"/api/courses/{cid}/review").status_code == 404


def test_signed_out_is_401(client):
    assert client.get("/api/courses/1/review").status_code == 401
