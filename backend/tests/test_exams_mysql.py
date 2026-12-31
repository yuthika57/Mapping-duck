"""Optional real-MySQL exam persistence checks (never use the supplied database).

Set EXAM_MYSQL_TEST_URL to a disposable-server connection whose user may create
databases. Each test creates and drops only its own exam_verify_<random> schema;
the database named in the supplied URL is never opened or modified. The normal
suite skips these tests. In-process locks are disabled to exercise InnoDB locks.
"""

from __future__ import annotations

import os
import re
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, nullcontext
from datetime import timedelta
from pathlib import Path
from threading import Barrier, Event, Lock
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, delete, func, inspect, select, text
from sqlalchemy.engine import make_url
from sqlalchemy.orm import sessionmaker

from app.ai import MockModelClient
from app.auth.security import utcnow
from app.db import Base
from app.exams import router as exams
from app.main import app
from app.maps.router import model_client
from app.models import (
    Course,
    CourseMap,
    Exam,
    ExamAttempt,
    ExamCitation,
    ExamQuestion,
    ExamRequest,
    MapNode,
    User,
)
from tests.test_exams import answers, draft, grading, key, make_exam, setup_map, submit
from tests.test_maps import sign_up

pytestmark = pytest.mark.skipif(
    not os.getenv("EXAM_MYSQL_TEST_URL"), reason="Set EXAM_MYSQL_TEST_URL for disposable MySQL checks."
)


@pytest.fixture
def mysql_schema():
    supplied = make_url(os.environ["EXAM_MYSQL_TEST_URL"])
    if supplied.get_backend_name() != "mysql":
        pytest.fail("EXAM_MYSQL_TEST_URL must name a MySQL server.")
    name = f"exam_verify_{uuid4().hex}"
    assert re.fullmatch(r"exam_verify_[0-9a-f]{32}", name)
    # Connect without the user-supplied database: it is never a test target.
    admin = create_engine(supplied.set(database=None), isolation_level="AUTOCOMMIT")
    target_url = supplied.set(database=name)
    engine = None
    created = False
    try:
        with admin.connect() as conn:
            conn.exec_driver_sql(f"CREATE DATABASE {name} CHARACTER SET utf8mb4")
            created = True
        engine = create_engine(target_url, pool_pre_ping=True, pool_size=8, max_overflow=4)
        with engine.connect() as conn:
            version = conn.scalar(text("SELECT VERSION()"))
            isolation = conn.scalar(text("SELECT @@transaction_isolation"))
            print(f"MySQL exam verification: {version}; isolation={isolation}")
        yield target_url, engine
    finally:
        if engine is not None:
            engine.dispose()
        if created:
            with admin.connect() as conn:
                conn.exec_driver_sql(f"DROP DATABASE {name}")
        admin.dispose()


@pytest.fixture
def db_factory(mysql_schema):
    _, engine = mysql_schema
    Base.metadata.create_all(engine)
    return sessionmaker(bind=engine)


@pytest.fixture(autouse=True)
def database_locks_only(monkeypatch):
    monkeypatch.setattr(exams, "_locks", defaultdict(nullcontext))


@pytest.fixture
def uploads(tmp_path, monkeypatch):
    monkeypatch.setenv("UPLOAD_DIR", str(tmp_path))


@pytest.fixture
def model(client):
    result = MockModelClient()
    app.dependency_overrides[model_client] = lambda: result
    return result


class BlockedModel:
    """Hold exactly the selected model operation outside all DB transactions."""

    def __init__(self, delegate, schema_name):
        self.delegate = delegate
        self.schema_name = schema_name
        self.entered = Event()
        self.release = Event()
        self.calls = 0
        self._lock = Lock()

    def generate_json(self, **kwargs):
        if kwargs["schema"].__name__ == self.schema_name:
            with self._lock:
                self.calls += 1
            self.entered.set()
            if not self.release.wait(15):
                raise AssertionError("Timed out waiting for the test to release model work.")
        return self.delegate.generate_json(**kwargs)


def block_model(model, schema_name):
    blocked = BlockedModel(model, schema_name)
    app.dependency_overrides[model_client] = lambda: blocked
    return blocked


def count(db_factory, entity, *where):
    with db_factory() as db:
        return db.scalar(select(func.count()).select_from(entity).where(*where))


def test_mysql_concurrent_duplicate_generation_commits_once(client, uploads, model, db_factory):
    _, map_data, passages = setup_map(client, model)
    model.responses.append(draft(map_data, passages))
    blocked = block_model(model, "ExamDraft")
    request_id = key()
    url, body = f"/api/maps/{map_data['id']}/exams", {"request_id": request_id}
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(client.post, url, json=body)
        try:
            assert blocked.entered.wait(5), "Generation never reached its model call."
            duplicate = client.post(url, json=body)
            assert duplicate.status_code == 202, duplicate.text
            assert duplicate.json()["state"] == "pending"
            assert blocked.calls == 1
        finally:
            blocked.release.set()
        saved = first.result(timeout=10)
    assert saved.status_code == 201, saved.text
    replay = client.post(url, json=body)
    assert replay.status_code == 200 and replay.json() == saved.json()
    assert count(db_factory, Exam) == 1
    assert count(db_factory, ExamRequest) == 1
    assert blocked.calls == 1


def test_mysql_concurrent_duplicate_grading_commits_once(client, uploads, model, db_factory):
    _, _, _, raw, exam, _ = make_exam(client, model)
    model.responses.append(grading(raw))
    blocked = block_model(model, "ExamGrade")
    request_id = key()
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(submit, client, exam, request_id)
        try:
            assert blocked.entered.wait(5), "Grading never reached its model call."
            duplicate = submit(client, exam, request_id)
            assert duplicate.status_code == 202, duplicate.text
            assert duplicate.json()["attempt_id"]
            assert blocked.calls == 1
        finally:
            blocked.release.set()
        saved = first.result(timeout=10)
    assert saved.status_code == 201, saved.text
    replay = submit(client, exam, request_id)
    assert replay.status_code == 200 and replay.json() == saved.json()
    assert count(db_factory, ExamAttempt) == 1
    assert count(db_factory, ExamAttempt, ExamAttempt.state == "completed") == 1


@pytest.mark.parametrize("operation", ["generate", "grade"])
def test_mysql_pending_reservation_counts_toward_capacity(
    client, uploads, model, db_factory, monkeypatch, operation,
):
    if operation == "generate":
        _, map_data, passages = setup_map(client, model)
        model.responses.append(draft(map_data, passages))
        monkeypatch.setattr(exams, "MAX_EXAMS_PER_MAP", 1)
        blocked = block_model(model, "ExamDraft")

        def post(request_id):
            return client.post(f"/api/maps/{map_data['id']}/exams", json={"request_id": request_id})
    else:
        _, _, _, raw, exam, _ = make_exam(client, model)
        model.responses.append(grading(raw))
        monkeypatch.setattr(exams, "MAX_ATTEMPTS_PER_EXAM", 1)
        blocked = block_model(model, "ExamGrade")

        def post(request_id):
            return submit(client, exam, request_id)

    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(post, key())
        try:
            assert blocked.entered.wait(5)
            over_capacity = post(key())
            assert over_capacity.status_code == 422, over_capacity.text
            assert blocked.calls == 1
        finally:
            blocked.release.set()
        assert first.result(timeout=10).status_code == 201
    entity = Exam if operation == "generate" else ExamAttempt
    assert count(db_factory, entity) == 1


def test_mysql_cancel_during_grading_fences_late_worker(client, uploads, model, db_factory):
    cid, map_data, _, raw, exam, _ = make_exam(client, model)
    model.responses.append(grading(raw))
    blocked = block_model(model, "ExamGrade")
    request_id = key()
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(submit, client, exam, request_id)
        try:
            assert blocked.entered.wait(5)
            pending = client.get(f"/api/exam-requests/{request_id}").json()
            assert pending["state"] == "pending"
            cancelled = client.post(f"/api/exam-requests/{request_id}/cancel", json={
                "operation": "grade", "course_id": cid, "map_id": map_data["id"], "exam_id": exam["id"],
            })
            assert cancelled.status_code == 200, cancelled.text
            assert cancelled.json()["state"] == "cancelled"
        finally:
            blocked.release.set()
        response = first.result(timeout=10)
    assert response.status_code == 409, response.text
    recovered = client.get(f"/api/exam-attempts/{pending['attempt_id']}").json()
    assert recovered["state"] == "cancelled" and recovered["results"] is None
    assert recovered["answers"] == answers()
    assert count(db_factory, ExamAttempt, ExamAttempt.state == "completed") == 0
    assert submit(client, exam, request_id).status_code == 409


def test_mysql_different_owners_cancel_fresh_requests_with_empty_receipts(
    client, model, db_factory, monkeypatch,
):
    # Separate browser sessions and owners must not rely on a shared course or
    # owner lock to avoid next-key/gap lock deadlocks in an empty receipt index.
    with TestClient(app) as other_client:
        browsers = [client, other_client]
        contexts = []
        owners = []
        for index, browser in enumerate(browsers):
            sign_up(browser, f"empty-cancel-{index}@example.edu")
            course = browser.post("/api/courses", json={"name": f"Owner {index}"})
            assert course.status_code == 201, course.text
            with db_factory() as db:
                owner_id = db.get(Course, course.json()["id"]).user_id
                record = CourseMap(
                    user_id=owner_id, course_id=course.json()["id"],
                    passages_hash="0" * 64, passage_count=0,
                )
                db.add(record)
                db.commit()
                contexts.append({"operation": "generate", "course_id": record.course_id,
                                 "map_id": record.id})
                owners.append(owner_id)
        assert owners[0] != owners[1]
        assert count(db_factory, ExamRequest) == 0
        quota_reads_ready = Barrier(2)
        real_bound = exams._bound_cancellation_creation
        checked_owners = set()
        checked_lock = Lock()

        def both_empty_reads_before_insert(db, user_id):
            real_bound(db, user_id)
            with checked_lock:
                first_check = user_id not in checked_owners
                checked_owners.add(user_id)
            if first_check:
                # On the broken path both FOR UPDATE queries hold compatible
                # empty-index gap locks; their subsequent inserts deadlock.
                # Synchronize only the first attempt so a transaction retry,
                # if supported, would not itself become stuck at this barrier.
                quota_reads_ready.wait(timeout=10)

        monkeypatch.setattr(exams, "_bound_cancellation_creation", both_empty_reads_before_insert)
        request_ids = [key(), key()]
        with ThreadPoolExecutor(max_workers=2) as pool:
            pending = [pool.submit(browser.post, f"/api/exam-requests/{request_id}/cancel", json=body)
                       for browser, request_id, body in zip(browsers, request_ids, contexts, strict=True)]
            responses = [request.result(timeout=15) for request in pending]
        assert [response.status_code for response in responses] == [200, 200], [
            response.text for response in responses
        ]
        assert count(db_factory, ExamRequest) == 2
        with db_factory() as db:
            rows = {row.request_id: row for row in db.scalars(select(ExamRequest))}
            for owner_id, request_id in zip(owners, request_ids, strict=True):
                assert rows[request_id].user_id == owner_id
                assert rows[request_id].state == "cancelled"
        for browser, request_id, body, response in zip(
            browsers, request_ids, contexts, responses, strict=True,
        ):
            assert response.json()["state"] == "cancelled"
            assert browser.get(f"/api/exam-requests/{request_id}").json() == response.json()
            assert browser.post(f"/api/exam-requests/{request_id}/cancel", json=body).json() == response.json()
            assert browser.post(f"/api/maps/{body['map_id']}/exams",
                                json={"request_id": request_id}).status_code == 409
        assert count(db_factory, ExamRequest) == 2
        assert model.calls == []


def test_mysql_cancellation_limit_serializes_across_courses_with_old_snapshots(
    client, uploads, model, db_factory, monkeypatch,
):
    cid, map_data, _ = setup_map(client, model)
    second_course = client.post("/api/courses", json={"name": "Other exam course"})
    assert second_course.status_code == 201, second_course.text
    with db_factory() as db:
        owner_id = db.get(CourseMap, map_data["id"]).user_id
        other_map = CourseMap(
            user_id=owner_id, course_id=second_course.json()["id"],
            passages_hash="0" * 64, passage_count=0,
        )
        db.add(other_map)
        db.commit()
        other_map_id = other_map.id
    bodies = [
        {"operation": "generate", "course_id": cid, "map_id": map_data["id"]},
        {"operation": "generate", "course_id": second_course.json()["id"],
         "map_id": other_map_id},
    ]
    monkeypatch.setattr(exams, "MAX_CANCELLATION_RECEIPTS", 2)
    seeded_id = key()
    seeded = client.post(f"/api/exam-requests/{seeded_id}/cancel", json=bodies[0])
    assert seeded.status_code == 200, seeded.text

    # Authentication may leave both sessions with an old snapshot showing one
    # free slot. Different courses require the owner lock to serialize quota
    # decisions; the old snapshot must be discarded before that lock is taken.
    snapshots_ready = Barrier(2)
    real_locked = exams._locked
    synchronized_courses = set()
    checked_lock = Lock()

    @contextmanager
    def old_snapshot_then_lock(db, user_id, course_id, **kwargs):
        with checked_lock:
            first_check = course_id not in synchronized_courses
            if first_check:
                synchronized_courses.add(course_id)
        if first_check:
            assert db.scalar(text("SELECT @@transaction_isolation")) == "REPEATABLE-READ"
            assert db.scalar(select(func.count()).select_from(ExamRequest).where(
                ExamRequest.user_id == user_id, ExamRequest.digest.is_(None),
            )) == 1
            snapshots_ready.wait(timeout=10)
        with real_locked(db, user_id, course_id, **kwargs):
            yield

    monkeypatch.setattr(exams, "_locked", old_snapshot_then_lock)
    ids = [key(), key()]
    calls = len(model.calls)
    with ThreadPoolExecutor(max_workers=2) as pool:
        pending = [pool.submit(client.post, f"/api/exam-requests/{request_id}/cancel", json=body)
                   for request_id, body in zip(ids, bodies, strict=True)]
        responses = [request.result(timeout=15) for request in pending]
    assert sorted(response.status_code for response in responses) == [200, 429], [
        response.text for response in responses
    ]
    assert count(db_factory, ExamRequest, ExamRequest.digest.is_(None)) == 2
    assert len(model.calls) == calls
    for request_id, body, response in zip(ids, bodies, responses, strict=True):
        if response.status_code == 429:
            assert int(response.headers["Retry-After"]) > 0
            assert client.get(f"/api/exam-requests/{request_id}").status_code == 404
        else:
            assert response.json()["state"] == "cancelled"
            # Recovery/replay remains available even though the quota is full.
            assert client.get(f"/api/exam-requests/{request_id}").json() == response.json()
            assert client.post(f"/api/exam-requests/{request_id}/cancel", json=body).json() == response.json()


def test_mysql_source_deletion_during_grading_rejects_result(client, uploads, model, db_factory):
    cid, _, _, raw, exam, _ = make_exam(client, model)
    model.responses.append(grading(raw))
    blocked = block_model(model, "ExamGrade")
    request_id = key()
    documents = client.get(f"/api/courses/{cid}/documents").json()
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(submit, client, exam, request_id)
        try:
            assert blocked.entered.wait(5)
            deleted = client.delete(f"/api/documents/{documents[1]['id']}")
            assert deleted.status_code == 204, deleted.text
            # This is MySQL's SET NULL action, not a test-fixture approximation.
            assert count(db_factory, ExamCitation, ExamCitation.passage_id.is_(None)) >= 1
        finally:
            blocked.release.set()
        response = first.result(timeout=10)
    assert response.status_code == 409, response.text
    receipt = client.get(f"/api/exam-requests/{request_id}").json()
    recovered = client.get(f"/api/exam-attempts/{receipt['attempt_id']}").json()
    assert recovered["state"] == "failed" and recovered["results"] is None
    assert recovered["answers"] == answers()
    assert client.get(f"/api/exams/{exam['id']}").json()["evidence_available"] is False


def test_mysql_expired_lease_fences_late_grade(client, uploads, model, db_factory):
    _, _, _, raw, exam, _ = make_exam(client, model)
    model.responses.append(grading(raw))
    blocked = block_model(model, "ExamGrade")
    request_id = key()
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(submit, client, exam, request_id)
        try:
            assert blocked.entered.wait(5)
            with db_factory() as db:
                row = db.scalar(select(ExamRequest).where(ExamRequest.request_id == request_id))
                row.lease_until = utcnow() - timedelta(seconds=1)
                db.commit()
            expired = client.get(f"/api/exam-requests/{request_id}")
            assert expired.status_code == 200 and expired.json()["state"] == "failed"
        finally:
            blocked.release.set()
        response = first.result(timeout=10)
    assert response.status_code == 409, response.text
    assert count(db_factory, ExamAttempt, ExamAttempt.state == "completed") == 0
    recovered = client.get(f"/api/exam-attempts/{expired.json()['attempt_id']}").json()
    assert recovered["answers"] == answers() and recovered["results"] is None


def test_mysql_raw_map_delete_cascades_but_receipt_is_terminal(client, uploads, model, db_factory):
    cid, map_data, _, raw, exam, create_request = make_exam(client, model)
    model.responses.append(grading(raw))
    grade_request = key()
    completed = submit(client, exam, grade_request)
    assert completed.status_code == 201, completed.text
    with db_factory() as db:
        # Bypass ORM relationship cascades: establish the real FK behavior.
        db.execute(delete(CourseMap).where(CourseMap.id == map_data["id"]))
        db.commit()
    for entity in (Exam, ExamQuestion, ExamCitation, ExamAttempt):
        assert count(db_factory, entity) == 0
    assert count(db_factory, ExamRequest) == 2
    assert client.get(f"/api/exams/{exam['id']}").status_code == 404
    for request_id in (create_request, grade_request):
        assert client.get(f"/api/exam-requests/{request_id}").status_code == 410
    assert client.post(f"/api/maps/{map_data['id']}/exams",
                       json={"request_id": create_request}).status_code == 410
    with db_factory() as db:
        db.execute(delete(Course).where(Course.id == cid))
        db.commit()
    assert count(db_factory, ExamRequest) == 0


def test_mysql_migration_preserves_existing_map_and_downgrades_cleanly(mysql_schema, monkeypatch):
    url, engine = mysql_schema
    config = Config(str(Path(__file__).parents[1] / "alembic.ini"))
    config.set_main_option("script_location", str(Path(__file__).parents[1] / "migrations"))
    monkeypatch.setenv("DATABASE_URL", url.render_as_string(hide_password=False))
    command.upgrade(config, "0010")
    with engine.begin() as conn:
        conn.execute(User.__table__.insert().values(
            id=1, email="migration-sentinel@example.edu", password_hash="not-a-login", role="student",
        ))
        conn.execute(Course.__table__.insert().values(id=1, user_id=1, name="Before exam migration"))
        conn.execute(CourseMap.__table__.insert().values(
            id=1, user_id=1, course_id=1, passages_hash="0" * 64, passage_count=0, removed_count=0,
        ))
        conn.execute(MapNode.__table__.insert().values(
            id=1, map_id=1, key="n1", label="Stored before migration", summary="Preserve this text.",
            confidence=0.9, check_this=False,
        ))
    command.upgrade(config, "head")
    tables = set(inspect(engine).get_table_names())
    exam_tables = {"exams", "exam_questions", "exam_citations", "exam_attempts", "exam_requests"}
    assert exam_tables <= tables
    with engine.connect() as conn:
        assert conn.scalar(select(MapNode.label).where(MapNode.id == 1)) == "Stored before migration"
        assert conn.scalar(text("SELECT version_num FROM alembic_version")) == "0011"
    command.downgrade(config, "0010")
    assert not exam_tables & set(inspect(engine).get_table_names())
    with engine.connect() as conn:
        assert conn.scalar(select(MapNode.label).where(MapNode.id == 1)) == "Stored before migration"
