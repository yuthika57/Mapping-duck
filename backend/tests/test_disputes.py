"""Disputes persist once, preserve evidence, and replay actual study progress."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from threading import Barrier, Event, local

import pytest
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import sessionmaker

from app.ai import MockModelClient
from app.db import Base
from app.explain import disputes
from app.explain.router import compare_limiter
from app.main import app
from app.maps.router import model_client
from app.models import Course, CourseMap, Explanation, ExplanationFlag, MapNode, User
from tests.test_maps import cite, sign_up
from tests.test_notebook import (
    CACHE_QUOTE,
    compare,
    flag,
    gray,
    make_tick,
    notebook,
    quiz,
    red,
    setup,
)
from tests.test_sharing import share, sign_up_viewer


@pytest.fixture
def uploads(tmp_path, monkeypatch):
    monkeypatch.setenv("UPLOAD_DIR", str(tmp_path))


@pytest.fixture
def model(client):
    mock = MockModelClient()
    app.dependency_overrides[model_client] = lambda: mock
    compare_limiter._failures.clear()
    return mock


@pytest.fixture
def tick(db_factory):
    return make_tick(db_factory)


def dispute(client, flag_id):
    response = client.post(f"/api/flags/{flag_id}/dispute")
    assert response.status_code == 200, response.text
    return response.json()


@pytest.mark.parametrize("status", ["correct", "incorrect", "missing", "not_covered"])
def test_every_status_persists_once_with_evidence_and_counts(
    client, uploads, model, db_factory, monkeypatch, status,
):
    _, map_id, p_cache, _ = setup(client, model)
    finding = flag("n1", status, cite(p_cache, CACHE_QUOTE),
                   "A cache stores recently used data")
    original = compare(client, model, map_id, finding)
    (saved,) = original["flags"]
    assert saved["status"] == status
    first_at = datetime(2026, 12, 2, 9, 0)
    monkeypatch.setattr(disputes, "utcnow", lambda: first_at)
    calls = len(model.calls)
    result = dispute(client, saved["id"])
    expected = {**original, "flags": [{**saved, "disputed": True}],
                "counts": {**original["counts"], status: 0, "disputed": 1}}
    assert result == expected
    monkeypatch.setattr(disputes, "utcnow", lambda: datetime(2026, 12, 3))
    assert dispute(client, saved["id"]) == expected
    assert client.get(f"/api/explanations/{original['id']}").json() == expected
    summary = client.get(f"/api/maps/{map_id}/explanations").json()[0]
    assert summary["counts"] == result["counts"]
    with db_factory() as db:
        assert db.get(ExplanationFlag, saved["id"]).disputed_at == first_at
    assert len(model.calls) == calls


def test_mixed_and_all_disputed_counts_keep_unjudged_separate(client, uploads, model):
    _, map_id, p_cache, p_write = setup(client, model)
    original = compare(client, model, map_id, gray(pid=p_cache), red(pid=p_write))
    one, two = original["flags"]
    partial = dispute(client, one["id"])
    assert partial["counts"]["disputed"] == partial["counts"]["incorrect"] == 1
    final = dispute(client, two["id"])
    assert final["counts"] == {"correct": 0, "incorrect": 0, "missing": 0,
                               "not_covered": 0, "disputed": 2, "unjudged": 0}


def test_foreign_owner_viewer_and_admin_cannot_dispute(client, uploads, model, db_factory):
    _, map_id, _, p_write = setup(client, model)
    saved = compare(client, model, map_id, red(pid=p_write))["flags"][0]
    share(client, map_id)
    sign_up_viewer(client)
    assert client.get(f"/api/shared-maps/{map_id}").status_code == 200
    assert client.post(f"/api/flags/{saved['id']}/dispute").status_code == 404
    sign_up(client, "other@example.edu")
    foreign = client.post(f"/api/flags/{saved['id']}/dispute")
    missing = client.post("/api/flags/99999/dispute")
    assert foreign.status_code == missing.status_code == 404
    assert foreign.json() == missing.json()
    with db_factory() as db:
        user = db.scalar(select(User).where(User.email == "other@example.edu"))
        user.role = "admin"
        db.commit()
    assert client.post(f"/api/flags/{saved['id']}/dispute").status_code == 404
    client.cookies.clear()
    assert client.post(f"/api/flags/{saved['id']}/dispute").status_code == 401
    with db_factory() as db:
        assert db.get(ExplanationFlag, saved["id"]).disputed_at is None


@pytest.mark.parametrize("cached", [False, True])
def test_disputed_hint_is_refused_before_cache_or_model(
    client, uploads, model, db_factory, cached,
):
    _, map_id, _, p_write = setup(client, model)
    saved = compare(client, model, map_id, red(pid=p_write))["flags"][0]
    if cached:
        with db_factory() as db:
            db.get(ExplanationFlag, saved["id"]).hint = "A prior private hint."
            db.commit()
    dispute(client, saved["id"])
    calls = len(model.calls)
    response = client.post(f"/api/flags/{saved['id']}/hint")
    assert response.status_code == 422
    assert "disputed" in response.json()["detail"]
    assert "private hint" not in response.text
    assert len(model.calls) == calls


def test_deleted_source_still_allows_dispute(client, uploads, model):
    cid, map_id, _, p_write = setup(client, model)
    saved = compare(client, model, map_id, red(pid=p_write))["flags"][0]
    docs = client.get(f"/api/courses/{cid}/documents").json()
    for doc in docs:
        assert client.delete(f"/api/documents/{doc['id']}").status_code == 204
    result = dispute(client, saved["id"])
    assert result["flags"][0]["disputed"]
    assert result["flags"][0]["citation"] is None


def test_sole_gap_disappears_without_fixed_credit(client, uploads, model):
    cid, map_id, _, p_write = setup(client, model)
    saved = compare(client, model, map_id, red(pid=p_write))["flags"][0]
    assert notebook(client, cid)["open_count"] == 1
    dispute(client, saved["id"])
    book = notebook(client, cid)
    assert book["open_count"] == book["fixed_count"] == 0
    assert client.get(f"/api/courses/{cid}/review").json()["items"] == []


def test_dispute_restores_earlier_gap_context(client, uploads, model, tick):
    cid, map_id, p_cache, _ = setup(client, model)
    earlier = compare(client, model, map_id, gray(pid=p_cache))
    tick()
    newer = compare(client, model, map_id, gray(pid=p_cache))
    tick()
    dispute(client, newer["flags"][0]["id"])
    (item,) = notebook(client, cid)["open"]
    assert item["explanation_id"] == earlier["id"]
    assert item["times_gray"] == 1
    assert client.get(f"/api/courses/{cid}/review").json()["open_count"] == 1


def test_disputing_correct_reopens_older_gap(client, uploads, model, tick):
    cid, map_id, p_cache, _ = setup(client, model)
    compare(client, model, map_id, gray(pid=p_cache))
    tick()
    correct = compare(client, model, map_id,
                      flag("n1", "correct", cite(p_cache, CACHE_QUOTE)))
    tick()
    assert notebook(client, cid)["fixed_count"] == 1
    dispute(client, correct["flags"][0]["id"])
    book = notebook(client, cid)
    assert book["open_count"] == 1 and book["fixed_count"] == 0


def test_independent_quiz_still_fixes_earlier_gap(client, uploads, model, tick):
    cid, map_id, p_cache, p_write = setup(client, model)
    compare(client, model, map_id, red(pid=p_write))
    tick()
    newer = compare(client, model, map_id, red(pid=p_write))
    tick()
    quiz(client, model, map_id, p_cache, p_write, [1, 2])
    tick()
    dispute(client, newer["flags"][0]["id"])
    book = notebook(client, cid)
    assert book["open_count"] == 0 and book["fixed_count"] == 1
    assert client.get(f"/api/courses/{cid}/review").json()["items"] == []


def test_concurrent_transactions_preserve_first_write(tmp_path, monkeypatch):
    """Two independent SQLite connections, not the shared in-memory fixture.

    Force both reads before either update, then hold the first uncommitted
    update until the second writer arrives. This validates actual transaction
    serialization; it is not a claim about MySQL's production isolation level.
    """
    engine = create_engine(f"sqlite:///{tmp_path / 'disputes.sqlite'}",
                           connect_args={"timeout": 10})
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine)
    with factory() as db:
        user = User(email="owner@example.edu", password_hash="unused")
        db.add(user)
        db.flush()
        course = Course(user_id=user.id, name="Example")
        db.add(course)
        db.flush()
        cmap = CourseMap(user_id=user.id, course_id=course.id,
                         passages_hash="0" * 64, passage_count=0)
        node = MapNode(key="n1", label="Cache", summary="Summary", confidence=.9)
        cmap.nodes.append(node)
        db.add(cmap)
        db.flush()
        explanation = Explanation(user_id=user.id, course_id=course.id,
                                  map_id=cmap.id, topic=["n1"], text="Original")
        saved = ExplanationFlag(node_id=node.id, status="incorrect", reason="Original reason",
                                confidence=.9)
        explanation.flags.append(saved)
        db.add(explanation)
        db.commit()
        user_id, flag_id = user.id, saved.id
    both_read = Barrier(2)
    first_written, second_arrived = Event(), Event()
    context = local()
    first_at, second_at = datetime(2026, 12, 2, 1), datetime(2026, 12, 2, 2)
    monkeypatch.setattr(disputes, "utcnow", lambda: context.at)

    @event.listens_for(engine, "before_cursor_execute")
    def before_update(conn, cursor, statement, parameters, execution_context, executemany):
        if statement.startswith("UPDATE flags"):
            both_read.wait(timeout=10)
            if context.at == second_at:
                assert first_written.wait(timeout=10)
                second_arrived.set()

    @event.listens_for(engine, "after_cursor_execute")
    def after_update(conn, cursor, statement, parameters, execution_context, executemany):
        if statement.startswith("UPDATE flags") and context.at == first_at:
            first_written.set()
            assert second_arrived.wait(timeout=10)

    def write(at):
        context.at = at
        with factory() as db:
            return disputes.dispute_flag(flag_id, db.get(User, user_id), db).model_dump()

    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            first, second = pool.submit(write, first_at), pool.submit(write, second_at)
            assert first.result(timeout=15) == second.result(timeout=15)
        with factory() as db:
            saved = db.get(ExplanationFlag, flag_id)
            assert saved.disputed_at == first_at
            assert saved.status == "incorrect" and saved.reason == "Original reason"
    finally:
        engine.dispose()
