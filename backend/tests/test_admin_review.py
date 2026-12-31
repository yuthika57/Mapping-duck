"""The real admin route exposes an exact numeric/metadata allowlist only."""

import base64
import json
import logging
from datetime import datetime, timedelta

import pytest
from sqlalchemy import event, select

from app.models import (
    FLAG_STATUSES,
    Course,
    CourseMap,
    Document,
    Explanation,
    ExplanationFlag,
    MapCitation,
    MapEdge,
    MapNode,
    Passage,
    User,
)
from tests.test_maps import sign_up
from tests.test_sharing import sign_up_viewer

PRIVATE = "PRIVATE_STUDENT_CONTENT_74b9"


def make_admin(client, db_factory):
    sign_up(client, "admin@example.edu")
    with db_factory() as db:
        user = db.scalar(select(User).where(User.email == "admin@example.edu"))
        user.role = "admin"
        db.commit()


def seed(db, *, email, at, disputed=True):
    """Populate text-bearing source/derived fields with a detectable sentinel."""
    user = User(email=email, password_hash=PRIVATE)
    db.add(user)
    db.flush()
    course = Course(user_id=user.id, name=PRIVATE)
    db.add(course)
    db.flush()
    doc = Document(user_id=user.id, course_id=course.id, filename=PRIVATE,
                   file_type="txt", kind="notes", size_bytes=10, sha256="0" * 64,
                   storage_path=PRIVATE, unit_count=1)
    passage = Passage(user_id=user.id, course_id=course.id, ordinal=0,
                      location=PRIVATE, text=PRIVATE)
    doc.passages.append(passage)
    db.add(doc)
    cmap = CourseMap(user_id=user.id, course_id=course.id, passages_hash="0" * 64,
                     passage_count=1)
    cmap.nodes = [MapNode(key=f"n{i}", label=PRIVATE, summary=PRIVATE,
                          confidence=.9, check_this=i == 1) for i in (1, 2)]
    db.add(cmap)
    db.flush()
    cmap.edges.append(MapEdge(source_id=cmap.nodes[0].id, target_id=cmap.nodes[1].id,
                              relation=PRIVATE, confidence=.9))
    cmap.nodes[0].citations.append(MapCitation(passage_id=passage.id, quote=PRIVATE))
    explanation = Explanation(user_id=user.id, course_id=course.id, map_id=cmap.id,
                              topic=["n1", "n2"], text=PRIVATE,
                              follow_up_question=PRIVATE, follow_up_answer=PRIVATE)
    explanation.flags = [
        ExplanationFlag(node_id=cmap.nodes[0].id, status=status, reason=PRIVATE,
                        passage_id=passage.id, quote=PRIVATE, student_quote=PRIVATE,
                        hint=PRIVATE, confidence=.9, disputed_at=at if disputed else None)
        for status in FLAG_STATUSES
    ]
    db.add(explanation)
    db.commit()
    return cmap.id, [f.id for f in explanation.flags]


def review(client, **params):
    response = client.get("/api/admin/review", params=params)
    assert response.status_code == 200, response.text
    return response.json()


def test_admin_route_authorization_and_empty_account(client, db_factory):
    assert client.get("/api/admin/review").status_code == 401
    sign_up(client, "student@example.edu")
    assert client.get("/api/admin/review").status_code == 403
    sign_up_viewer(client)
    assert client.get("/api/admin/review").status_code == 403
    make_admin(client, db_factory)
    assert client.get("/api/courses").json() == []
    assert review(client) == {
        "flag_count": 0, "disputed_count": 0,
        "disputed_by_status": dict.fromkeys(FLAG_STATUSES, 0),
        "node_count": 0, "check_this_count": 0, "disputes": [], "next_cursor": None,
    }
    with db_factory() as db:
        db.scalar(select(User).where(User.email == "admin@example.edu")).role = "student"
        db.commit()
    assert client.get("/api/admin/review").status_code == 403


def test_exact_allowlist_aggregate_counts_and_no_student_text(
    client, db_factory, caplog,
):
    with db_factory() as db:
        seed(db, email=f"{PRIVATE}@example.edu", at=datetime(2026, 12, 1))
        seed(db, email="another@example.edu", at=datetime(2026, 12, 2), disputed=False)
        engine = db.get_bind()
    make_admin(client, db_factory)
    statements = []

    def capture(conn, cursor, statement, parameters, context, executemany):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", capture)
    try:
        with caplog.at_level(logging.INFO):
            result = review(client)
            invalid = client.get("/api/admin/review", params={"cursor": "invalid-cursor!"})
            assert invalid.status_code == 422
    finally:
        event.remove(engine, "before_cursor_execute", capture)
    assert set(result) == {"flag_count", "disputed_count", "disputed_by_status",
                           "node_count", "check_this_count", "disputes", "next_cursor"}
    assert result["flag_count"] == 8 and result["disputed_count"] == 4
    assert result["node_count"] == 4 and result["check_this_count"] == 2
    assert result["disputed_by_status"] == dict.fromkeys(FLAG_STATUSES, 1)
    for row in result["disputes"]:
        assert set(row) == {"flag_id", "original_status", "disputed_at"}
    assert PRIVATE not in json.dumps(result)
    assert PRIVATE not in invalid.text
    assert PRIVATE not in caplog.text
    # Authorization legitimately reads the admin's own User/session; review
    # queries must not load any text-bearing columns from student records.
    student_queries = [s for s in statements if "FROM flags" in s or "FROM map_nodes" in s]
    assert student_queries
    for statement in student_queries:
        assert "flags.reason" not in statement and "flags.student_quote" not in statement
        assert "map_nodes.label" not in statement and "map_nodes.summary" not in statement
    assert not any("FROM explanations" in s or "FROM passages" in s for s in statements)


def test_keyset_ties_and_new_disputes_refresh_without_duplicates(client, db_factory):
    at = datetime(2026, 12, 1, 10)
    with db_factory() as db:
        _, old_ids = seed(db, email="owner@example.edu", at=at)
    make_admin(client, db_factory)
    first = review(client, limit=2)
    assert [r["flag_id"] for r in first["disputes"]] == sorted(old_ids, reverse=True)[:2]
    assert first["disputed_count"] == 4
    with db_factory() as db:
        _, new_ids = seed(db, email="later@example.edu", at=at + timedelta(seconds=1))
    second = review(client, limit=2, cursor=first["next_cursor"])
    assert second["disputed_count"] == 8
    assert [r["flag_id"] for r in second["disputes"]] == sorted(old_ids, reverse=True)[2:]
    assert second["next_cursor"] is None
    seen = [r["flag_id"] for r in first["disputes"] + second["disputes"]]
    assert len(set(seen)) == len(seen)
    refreshed = review(client)
    assert [r["flag_id"] for r in refreshed["disputes"]] == sorted(new_ids + old_ids, reverse=True)


def test_default_page_and_maximum_are_bounded(client, db_factory):
    with db_factory() as db:
        map_id, _ = seed(db, email="owner@example.edu", at=datetime(2026, 12, 1))
        explanation = db.scalar(select(Explanation).where(Explanation.map_id == map_id))
        node_id = explanation.flags[0].node_id
        for _ in range(101):
            explanation.flags.append(ExplanationFlag(
                node_id=node_id, status="correct", reason=PRIVATE, confidence=.9,
                disputed_at=datetime(2026, 12, 1),
            ))
        db.commit()
    make_admin(client, db_factory)
    assert len(review(client)["disputes"]) == 50
    assert len(review(client, limit=100)["disputes"]) == 100
    for limit in (0, -1, 101, "no"):
        assert client.get("/api/admin/review", params={"limit": limit}).status_code == 422


@pytest.mark.parametrize("value", [
    "not-base64!", "a" * 257, "", [], {"id": True, "at": "2026-12-01T00:00:00"},
    {"id": -1, "at": "2026-12-01T00:00:00"}, {"id": 2**80, "at": "2026-12-01"},
    {"id": 1, "at": "not-a-date"}, {"id": 1, "at": "2026-12-01T00:00:00Z"},
    {"id": 1, "at": 123}, {"id": 1, "at": "2026-12-01", "extra": PRIVATE},
])
def test_malformed_cursor_is_safe_422(client, db_factory, value):
    make_admin(client, db_factory)
    cursor = value if isinstance(value, str) else base64.urlsafe_b64encode(
        json.dumps(value).encode()).decode()
    response = client.get("/api/admin/review", params={"cursor": cursor})
    assert response.status_code == 422
    assert PRIVATE not in response.text
    if cursor:
        assert cursor not in response.text


def test_deletion_counts_retained_records_and_has_no_content_drillthrough(client, db_factory):
    with db_factory() as db:
        map_id, ids = seed(db, email="owner@example.edu", at=datetime(2026, 12, 1))
        _, other_ids = seed(db, email="other@example.edu", at=datetime(2026, 12, 1))
    make_admin(client, db_factory)
    assert review(client)["flag_count"] == 8
    assert client.get(f"/api/explanations/{ids[0]}").status_code == 404
    assert client.get(f"/api/maps/{map_id}").status_code == 404
    with db_factory() as db:
        db.delete(db.get(CourseMap, map_id))
        db.commit()
    result = review(client)
    assert result["flag_count"] == result["disputed_count"] == 4
    assert result["node_count"] == 2 and result["check_this_count"] == 1
    assert {r["flag_id"] for r in result["disputes"]} == set(other_ids)
