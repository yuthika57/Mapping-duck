"""Per-user budget on model calls (threat model T11): the limiter on its own
with a fake clock, then through the map and compare endpoints."""

import pytest

from app.ai import MockModelClient, ModelUnavailableError
from app.auth.ratelimit import COST_COMPARE, COST_MAP, ModelQuota, model_quota
from app.explain.router import compare_limiter
from app.main import app
from app.maps.router import model_client
from tests.test_maps import (
    CACHE_TEXT,
    WRITE_TEXT,
    cite,
    course_with_notes,
    sign_up,
    two_node_map,
)

# --- The limiter -------------------------------------------------------------


class FakeClock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


def test_spends_until_the_budget_is_used_then_waits_for_the_oldest():
    clock = FakeClock()
    quota = ModelQuota(units=5, window=600, clock=clock)
    assert quota.try_spend(1, 3) is None
    clock.now += 100
    assert quota.try_spend(1, 2) is None
    clock.now += 100
    # 5 of 5 used. One more unit is free once the first spend (3) expires,
    # 400 s from now.
    assert quota.try_spend(1, 1) == 400
    clock.now += 400
    assert quota.try_spend(1, 1) is None


def test_users_have_separate_budgets():
    quota = ModelQuota(units=3, window=600, clock=FakeClock())
    assert quota.try_spend(1, 3) is None
    assert quota.try_spend(1, 1) is not None
    assert quota.try_spend(2, 3) is None


def test_a_refused_spend_spends_nothing():
    quota = ModelQuota(units=3, window=600, clock=FakeClock())
    assert quota.try_spend(1, 2) is None
    assert quota.try_spend(1, 3) is not None  # too big now
    assert quota.try_spend(1, 1) is None  # the refused 3 was not taken


def test_refund_gives_back_the_latest_spend():
    quota = ModelQuota(units=3, window=600, clock=FakeClock())
    assert quota.try_spend(1, 3) is None
    quota.refund(1, 3)
    assert quota.try_spend(1, 3) is None
    quota.refund(2, 3)  # nothing spent: no error


# --- Through the API -----------------------------------------------------------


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


def student(client, model, email="ana@example.edu"):
    sign_up(client, email)
    cid, (p_cache, p_write) = course_with_notes(client, CACHE_TEXT, WRITE_TEXT)
    return cid, p_cache, p_write


def build(client, model, cid, p_cache, p_write):
    model.responses.append(two_node_map(p_cache, p_write))
    return client.post(f"/api/courses/{cid}/maps")


def compare(client, model, map_id, p_cache):
    model.responses.append({"flags": [{
        "node_id": "n1", "status": "correct", "reason": "Right.",
        "citation": cite(p_cache, "stores recently used data close to the processor"),
        "student_quote": "A cache stores recently used data", "confidence": 0.9,
    }]})
    return client.post(f"/api/maps/{map_id}/explanations", json={
        "topic": ["n1"], "text": "A cache stores recently used data close to the processor.",
    })


def test_map_and_compare_share_one_budget(client, uploads, model, monkeypatch):
    monkeypatch.setattr(model_quota, "units", COST_MAP + 2 * COST_COMPARE)
    cid, p_cache, p_write = student(client, model)

    r = build(client, model, cid, p_cache, p_write)
    assert r.status_code == 201, r.text
    map_id = r.json()["id"]
    assert compare(client, model, map_id, p_cache).status_code == 201
    assert compare(client, model, map_id, p_cache).status_code == 201

    calls = len(model.calls)
    r = compare(client, model, map_id, p_cache)
    assert r.status_code == 429
    assert "try again in about 10 minutes" in r.json()["detail"]
    assert int(r.headers["Retry-After"]) > 0
    assert build(client, model, cid, p_cache, p_write).status_code == 429
    assert len(model.calls) == calls  # refused before the model was called


def test_failed_model_calls_still_count(client, uploads, model, monkeypatch):
    monkeypatch.setattr(model_quota, "units", 2 * COST_MAP)
    cid, p_cache, p_write = student(client, model)
    for _ in range(2):
        model.responses.append(ModelUnavailableError("down"))
        model.responses.append(ModelUnavailableError("down"))
        assert client.post(f"/api/courses/{cid}/maps").status_code == 503
    assert build(client, model, cid, p_cache, p_write).status_code == 429


def test_another_students_budget_is_untouched(client, uploads, model, monkeypatch):
    monkeypatch.setattr(model_quota, "units", COST_MAP)
    cid, p_cache, p_write = student(client, model)
    assert build(client, model, cid, p_cache, p_write).status_code == 201
    assert build(client, model, cid, p_cache, p_write).status_code == 429
    model.responses.clear()  # the refused build never used its queued reply

    cid, p_cache, p_write = student(client, model, "bo@example.edu")
    assert build(client, model, cid, p_cache, p_write).status_code == 201


def test_requests_refused_before_the_model_cost_nothing(client, uploads, model, monkeypatch):
    monkeypatch.setattr(model_quota, "units", COST_MAP)
    sign_up(client, "ana@example.edu")
    empty = client.post("/api/courses", json={"name": "Empty"}).json()["id"]
    for _ in range(3):  # 422: no files yet, so no model call and no units spent
        assert client.post(f"/api/courses/{empty}/maps").status_code == 422
    cid, (p_cache, p_write) = course_with_notes(client, CACHE_TEXT, WRITE_TEXT)
    assert build(client, model, cid, p_cache, p_write).status_code == 201


def test_quizzes_and_contradiction_checks_spend_from_the_same_budget(
    client, uploads, model, monkeypatch
):
    from app.auth.ratelimit import COST_CONTRADICTION_CHECK, COST_QUIZ

    monkeypatch.setattr(model_quota, "units", COST_MAP + COST_QUIZ + COST_CONTRADICTION_CHECK)
    cid, p_cache, p_write = student(client, model)
    map_id = build(client, model, cid, p_cache, p_write).json()["id"]

    model.responses.append({"questions": [{
        "node_id": "n1", "question": "Where?", "choices": ["A", "B", "C"], "answer_index": 0,
        "explanation": "The notes say so.",
        "citation": cite(p_cache, "stores recently used data close to the processor"),
    }]})
    assert client.post(f"/api/maps/{map_id}/nodes/n1/quiz").status_code == 201

    # Both files are notes, so add a slides file to have two sides to check.
    r = client.post(f"/api/courses/{cid}/documents", data={"kind": "slides"},
                    files={"file": ("slides.txt", b"Write-back caches delay the write.")})
    assert r.status_code == 201, r.text
    assert client.post(f"/api/courses/{cid}/contradiction-checks").status_code == 201

    calls = len(model.calls)
    assert client.post(f"/api/maps/{map_id}/nodes/n1/quiz").status_code == 429
    assert client.post(f"/api/courses/{cid}/contradiction-checks").status_code == 429
    assert len(model.calls) == calls
