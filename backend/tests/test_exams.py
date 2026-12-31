"""Saved short-answer exams: batch grading, privacy, recovery and evidence."""

import asyncio
from datetime import timedelta
from uuid import uuid4

import pytest
from sqlalchemy import func, select

from app.ai import MockModelClient, ModelError, ModelUnavailableError
from app.auth.security import utcnow
from app.exams import router as exams
from app.main import app
from app.maps.router import model_client
from app.models import Exam, ExamAttempt, ExamRequest, Passage
from tests.test_maps import (
    CACHE_TEXT,
    WRITE_TEXT,
    cite,
    course_with_notes,
    sign_up,
    two_node_map,
)


@pytest.fixture
def uploads(tmp_path, monkeypatch):
    monkeypatch.setenv("UPLOAD_DIR", str(tmp_path))


@pytest.fixture
def model(client):
    model = MockModelClient()
    app.dependency_overrides[model_client] = lambda: model
    return model


def key():
    return str(uuid4())


def setup_map(client, model):
    sign_up(client, "exam-owner@example.edu")
    cid, passages = course_with_notes(client, CACHE_TEXT, WRITE_TEXT,
        "Virtual memory gives each process its own address space.",
        "Page tables translate virtual addresses into physical addresses.")
    p1, p2, p3, p4 = passages
    content = two_node_map(p1, p2)
    content["nodes"].extend([
        {"id": "n3", "label": "Virtual memory", "summary": "Process address space.",
         "confidence": .9, "citations": [cite(p3, "each process its own address space")]},
        {"id": "n4", "label": "Page table", "summary": "Address translation.",
         "confidence": .9, "citations": [cite(p4, "translate virtual addresses into physical addresses")]},
    ])
    content["edges"].append({"source": "n4", "target": "n3", "relation": "implements",
        "confidence": .9, "citations": [cite(p4, "translate virtual addresses into physical addresses")]})
    model.responses.append(content)
    response = client.post(f"/api/courses/{cid}/maps")
    assert response.status_code == 201, response.text
    return cid, response.json(), passages


def draft(map_data, passages):
    p1, p2, *_ = passages
    edge = f"edge:{map_data['edges'][0]['edge_id']}"
    return {"questions": [
        {"prompt": "Explain what a cache does and give a use from these notes.", "criteria": [
            {"target_id": "node:n1", "expected": "A cache stores recent data near the processor.",
             "citation": cite(p1, "stores recently used data close to the processor")}]},
        {"prompt": "How does the write-through policy relate to a cache?", "criteria": [
            {"target_id": edge, "expected": "Write-through is a cache policy.",
             "citation": cite(p2, "Write-through caches write every store")}]},
        {"prompt": "A write-through cache receives a store. Explain the policy and what happens.",
         "criteria": [
            {"target_id": "node:n2", "expected": "Every store reaches memory immediately.",
             "citation": cite(p2, "write every store to memory immediately")},
            {"target_id": edge, "expected": "This is an application of the cache policy.",
             "citation": cite(p2, "Write-through caches write every store")}]},
    ]}


def make_exam(client, model):
    cid, map_data, passages = setup_map(client, model)
    raw = draft(map_data, passages)
    model.responses.append(raw)
    request_id = key()
    response = client.post(f"/api/maps/{map_data['id']}/exams", json={"request_id": request_id})
    assert response.status_code == 201, response.text
    return cid, map_data, passages, raw, response.json(), request_id


def answers():
    return [
        {"question_id": "q1", "text": "A cache keeps recently used data close to the processor."},
        {"question_id": "q2", "text": "Write-through is unrelated to caching."},
        {"question_id": "q3", "text": "The cache policy writes every store to memory immediately."},
    ]


def grading(raw):
    judgments = []
    for qi, question in enumerate(raw["questions"], 1):
        for ci, criterion in enumerate(question["criteria"], 1):
            wrong = qi == 2
            judgments.append({
                "question_id": f"q{qi}", "criterion_id": f"q{qi}c{ci}",
                "student_quote": answers()[qi - 1]["text"], "citation": criterion["citation"],
                "status": "needs_practice" if wrong else "understood",
                "reason": "contradiction" if wrong else "demonstrated",
                "feedback": "Compare the policy with the cited source." if wrong else "This demonstrates the requested idea.",
                "confidence": .95,
            })
    return {"judgments": judgments}


def submit(client, exam, request_id=None, value=None):
    return client.post(f"/api/exams/{exam['id']}/attempts", json={
        "request_id": request_id or key(), "answers": answers() if value is None else value,
    })


def test_three_questions_then_cited_grades_untested_and_no_notebook_events(client, uploads, model):
    cid, map_data, _, raw, exam, _ = make_exam(client, model)
    before = client.get(f"/api/courses/{cid}/notebook").json()
    assert len(exam["questions"]) == 3
    assert set(exam["questions"][0]) == {"id", "position", "prompt"}
    assert client.get(f"/api/exams/{exam['id']}").json() == exam
    assert client.get(f"/api/maps/{map_data['id']}/exams").json()["items"][0]["attempt_count"] == 0
    model.responses.append(grading(raw))
    response = submit(client, exam)
    assert response.status_code == 201, response.text
    attempt = response.json()
    assert attempt["state"] == "completed" and attempt["grading_complete"]
    assert attempt["results"]["coverage"] == {
        "concepts": {"total": 4, "asked": 2, "reliably_assessed": 2,
                     "understood": 2, "needs_practice": 0, "untested": 2},
        "relationships": {"total": 2, "asked": 1, "reliably_assessed": 1,
                          "understood": 0, "needs_practice": 1, "untested": 1},
    }
    for target in attempt["results"]["targets"]:
        assert "citations" not in target
        if target["id"] in ("node:n3", "node:n4"):
            assert target["status"] == "untested" and target["reason"] == "not_asked"
    criterion = attempt["results"]["questions"][1]["criteria"][0]
    assert criterion["citation"]["location"] == "notes1.txt"
    assert criterion["student_quote"] == answers()[1]["text"]
    assert client.get(f"/api/exam-attempts/{attempt['id']}").json() == attempt
    assert client.get(f"/api/courses/{cid}/notebook").json() == before


@pytest.mark.parametrize("value", [answers()[:2], answers() + [answers()[0]],
    [{"question_id": "q1", "text": " "}, *answers()[1:]],
    [answers()[0], answers()[0], answers()[2]],
    [{"question_id": "foreign", "text": "words"}, *answers()[1:]],
    [{"question_id": "q1", "text": "a" * 2001}, *answers()[1:]],
])
def test_all_three_answers_are_required_before_model_or_persistence(client, uploads, model, db_factory, value):
    *_, exam, _ = make_exam(client, model)
    calls = len(model.calls)
    assert submit(client, exam, value=value).status_code == 422
    assert len(model.calls) == calls
    with db_factory() as db:
        assert list(db.scalars(select(ExamAttempt))) == []


def test_generation_never_saves_a_partial_exam(client, uploads, model, db_factory):
    _, map_data, passages = setup_map(client, model)
    raw = draft(map_data, passages)
    raw["questions"].pop()
    model.responses.append(raw)
    request_id = key()
    response = client.post(f"/api/maps/{map_data['id']}/exams", json={"request_id": request_id})
    assert response.status_code == 502
    failed = client.get(f"/api/exam-requests/{request_id}").json()
    assert failed["state"] == "failed" and failed["error_code"] is None
    with db_factory() as db:
        assert list(db.scalars(select(Exam))) == []


def test_replay_and_saved_reads_work_without_a_model(client, uploads, model):
    _, map_data, _, raw, exam, request_id = make_exam(client, model)
    model.responses.append(grading(raw))
    attempt_request = key()
    attempt = submit(client, exam, attempt_request).json()
    calls = len(model.calls)

    def no_provider():
        raise AssertionError("Provider must not be initialized for recovery.")

    app.dependency_overrides[model_client] = no_provider
    repeat = client.post(f"/api/maps/{map_data['id']}/exams", json={"request_id": request_id})
    assert repeat.status_code == 200 and repeat.json() == exam
    repeat = submit(client, exam, attempt_request)
    assert repeat.status_code == 200 and repeat.json() == attempt
    assert client.get(f"/api/exam-requests/{attempt_request}").json()["attempt_id"] == attempt["id"]
    assert client.get(f"/api/exam-attempts/{attempt['id']}").status_code == 200
    changed = answers()
    changed[0]["text"] = "A different answer"
    assert submit(client, exam, attempt_request, changed).status_code == 409
    assert len(model.calls) == calls


@pytest.mark.parametrize("error_type,status", [(ModelError, 502), (ModelUnavailableError, 503)])
def test_failed_grading_recovers_answers_and_accepts_fresh_retry(
    client, uploads, model, error_type, status,
):
    _, _, _, raw, exam, _ = make_exam(client, model)
    model.responses.append(error_type("private provider message"))
    request_id = key()
    response = submit(client, exam, request_id)
    assert response.status_code == status and "private provider" not in response.text
    receipt = client.get(f"/api/exam-requests/{request_id}").json()
    assert receipt["state"] == "failed" and "answers" not in receipt
    assert receipt["error_code"] == "grading_unavailable"
    recovered = client.get(f"/api/exam-attempts/{receipt['attempt_id']}").json()
    assert recovered["answers"] == answers() and recovered["results"] is None
    assert recovered["state"] == "failed"

    # MR !71 recovers the failed receipt, then submits restored answers with
    # a fresh UUID. Reusing the failed UUID must not spend another model call.
    calls = len(model.calls)
    assert submit(client, exam, request_id, recovered["answers"]).status_code == 409
    assert len(model.calls) == calls
    model.responses.append(grading(raw))
    retry_id = key()
    retried = submit(client, exam, retry_id, recovered["answers"])
    assert retried.status_code == 201, retried.text
    completed = retried.json()
    assert completed["state"] == "completed" and completed["grading_complete"]
    assert completed["answers"] == recovered["answers"]
    assert completed["id"] != recovered["id"]
    assert client.get(f"/api/exam-requests/{retry_id}").json()["state"] == "completed"
    assert client.get(f"/api/exam-attempts/{recovered['id']}").json() == recovered
    assert len(model.calls) == calls + 1


def test_owner_isolation_all_routes_and_receipts(client, uploads, model):
    cid, map_data, _, raw, exam, request_id = make_exam(client, model)
    model.responses.append(grading(raw))
    attempt_request = key()
    attempt = submit(client, exam, attempt_request).json()
    sign_up(client, "another-owner@example.edu")
    calls = len(model.calls)
    for url in (f"/api/maps/{map_data['id']}/exams", f"/api/exams/{exam['id']}",
                f"/api/exams/{exam['id']}/attempts", f"/api/exam-attempts/{attempt['id']}",
                f"/api/exam-requests/{request_id}", f"/api/exam-requests/{attempt_request}"):
        assert client.get(url).status_code == 404
    assert submit(client, exam).status_code == 404
    assert client.post(f"/api/maps/{map_data['id']}/exams", json={"request_id": request_id}).status_code == 404
    assert client.post(f"/api/exam-requests/{request_id}/cancel", json={
        "operation": "generate", "course_id": cid, "map_id": map_data["id"],
    }).status_code == 404
    assert len(model.calls) == calls
    client.cookies.clear()
    assert client.get(f"/api/exams/{exam['id']}").status_code == 401


def test_deletion_suppresses_sources_and_blocks_grading(client, uploads, model):
    cid, _, _, raw, exam, _ = make_exam(client, model)
    model.responses.append(grading(raw))
    attempt = submit(client, exam).json()
    documents = client.get(f"/api/courses/{cid}/documents").json()
    assert client.delete(f"/api/documents/{documents[1]['id']}").status_code == 204
    assert client.get(f"/api/exams/{exam['id']}").json()["evidence_available"] is False
    reread = client.get(f"/api/exam-attempts/{attempt['id']}").json()
    criterion = reread["results"]["questions"][1]["criteria"][0]
    assert criterion["status"] == "needs_practice"
    assert criterion["citation"] is None and not criterion["expected"]
    assert not criterion["evidence_available"]
    assert "Compare the policy" not in criterion["feedback"]
    assert submit(client, exam).status_code == 409


def test_source_deleted_during_grading_leaves_answers_but_no_grade(client, uploads, model, monkeypatch, db_factory):
    _, _, passages, raw, exam, _ = make_exam(client, model)
    real_grade = exams.grade_exam

    def remove_source(*args, **kwargs):
        result = real_grade(*args, **kwargs)
        with db_factory() as db:
            db.delete(db.get(Passage, int(passages[1][1:])))
            db.commit()
        return result

    monkeypatch.setattr(exams, "grade_exam", remove_source)
    model.responses.append(grading(raw))
    request_id = key()
    assert submit(client, exam, request_id).status_code == 409
    receipt = client.get(f"/api/exam-requests/{request_id}").json()
    attempt = client.get(f"/api/exam-attempts/{receipt['attempt_id']}").json()
    assert attempt["state"] == "failed" and attempt["results"] is None
    assert attempt["answers"] == answers()


def test_cancellation_tombstone_blocks_late_creation(client, uploads, model):
    cid, map_data, _ = setup_map(client, model)
    request_id = key()
    body = {"operation": "generate", "course_id": cid, "map_id": map_data["id"]}
    result = client.post(f"/api/exam-requests/{request_id}/cancel", json=body)
    assert result.status_code == 200 and result.json()["state"] == "cancelled"
    assert client.post(f"/api/exam-requests/{request_id}/cancel", json=body).json() == result.json()
    calls = len(model.calls)
    assert client.post(f"/api/maps/{map_data['id']}/exams", json={"request_id": request_id}).status_code == 409
    assert len(model.calls) == calls


def test_new_cancellation_receipts_are_bounded_across_courses_and_keep_tombstones(
    client, uploads, model, db_factory, monkeypatch,
):
    from fastapi import HTTPException

    cid, map_data, _, _, exam, _ = make_exam(client, model)
    other_cid, passages = course_with_notes(client, CACHE_TEXT, WRITE_TEXT)
    model.responses.append(two_node_map(*passages))
    other_map = client.post(f"/api/courses/{other_cid}/maps").json()
    monkeypatch.setattr(exams, "MAX_CANCELLATION_RECEIPTS", 2)
    clock = utcnow().replace(microsecond=0)
    monkeypatch.setattr(exams, "utcnow", lambda: clock)
    calls = len(model.calls)

    def exhausted(*_):
        raise HTTPException(429, "Model quota exhausted.")

    monkeypatch.setattr(exams, "spend_model_quota", exhausted)
    contexts = [
        {"operation": "generate", "course_id": cid, "map_id": map_data["id"]},
        {"operation": "grade", "course_id": cid, "map_id": map_data["id"], "exam_id": exam["id"]},
    ]
    receipts = []
    for body in contexts:
        request_id = key()
        response = client.post(f"/api/exam-requests/{request_id}/cancel", json=body)
        assert response.status_code == 200, response.text
        receipts.append(request_id)
    with db_factory() as db:
        for request_id in receipts:
            row = db.scalar(select(ExamRequest).where(ExamRequest.request_id == request_id))
            row.created_at = clock  # deterministic boundary, independent of DB clock
        db.commit()
    other_body = {"operation": "generate", "course_id": other_cid, "map_id": other_map["id"]}
    refused_id = key()
    refused = client.post(f"/api/exam-requests/{refused_id}/cancel", json=other_body)
    assert refused.status_code == 429
    assert 1 <= int(refused.headers["Retry-After"]) <= exams.CANCELLATION_WINDOW_SECONDS
    assert client.get(f"/api/exam-requests/{refused_id}").status_code == 404
    with db_factory() as db:
        assert db.scalar(select(func.count()).select_from(ExamRequest)) == 3  # generation + 2 tombstones

    # Repeated cancellation and recovery bypass the exhausted creation budget.
    for request_id, body in zip(receipts, contexts, strict=True):
        assert client.post(f"/api/exam-requests/{request_id}/cancel", json=body).status_code == 200
        assert client.get(f"/api/exam-requests/{request_id}").json()["state"] == "cancelled"
    clock += timedelta(seconds=exams.CANCELLATION_WINDOW_SECONDS)
    assert client.post(f"/api/exam-requests/{refused_id}/cancel", json=other_body).status_code == 200
    assert client.post(f"/api/maps/{map_data['id']}/exams", json={"request_id": receipts[0]}).status_code == 409
    assert len(model.calls) == calls
    with db_factory() as db:
        assert db.scalar(select(func.count()).select_from(ExamRequest)) == 4


def test_cancellation_limit_does_not_block_pending_or_completed_recovery(
    client, uploads, model, monkeypatch, db_factory,
):
    cid, map_data, _, raw, exam, completed_id = make_exam(client, model)
    monkeypatch.setattr(exams, "MAX_CANCELLATION_RECEIPTS", 1)
    generate_body = {"operation": "generate", "course_id": cid, "map_id": map_data["id"]}
    unknown_id = key()
    assert client.post(f"/api/exam-requests/{unknown_id}/cancel", json=generate_body).status_code == 200
    assert client.post(f"/api/exam-requests/{key()}/cancel", json=generate_body).status_code == 429
    completed = client.post(f"/api/exam-requests/{completed_id}/cancel", json=generate_body)
    assert completed.status_code == 200 and completed.json()["exam_id"] == exam["id"]
    assert completed.json()["state"] == "completed"
    request_id = key()
    real_grade = exams.grade_exam

    def cancel_at_limit(*args, **kwargs):
        body = {"operation": "grade", "course_id": cid, "map_id": map_data["id"], "exam_id": exam["id"]}
        cancelled = client.post(f"/api/exam-requests/{request_id}/cancel", json=body)
        assert cancelled.status_code == 200 and cancelled.json()["state"] == "cancelled"
        return real_grade(*args, **kwargs)

    monkeypatch.setattr(exams, "grade_exam", cancel_at_limit)
    model.responses.append(grading(raw))
    assert submit(client, exam, request_id).status_code == 409
    receipt = client.get(f"/api/exam-requests/{request_id}").json()
    recovered = client.get(f"/api/exam-attempts/{receipt['attempt_id']}")
    assert recovered.status_code == 200
    assert recovered.json()["state"] == "cancelled" and recovered.json()["answers"] == answers()
    # Cancelling an accepted attempt is not creation of a cancellation receipt.
    # Once the original tombstone leaves the window, its slot is available even
    # though the just-cancelled accepted attempt remains recent and recoverable.
    with db_factory() as db:
        original = db.scalar(select(ExamRequest).where(ExamRequest.request_id == unknown_id))
        original.created_at = utcnow() - timedelta(seconds=exams.CANCELLATION_WINDOW_SECONDS)
        db.commit()
    assert client.post(f"/api/exam-requests/{key()}/cancel", json=generate_body).status_code == 200


def test_invalid_cancellation_contexts_allocate_no_receipts_or_retained_locks(
    client, uploads, model, db_factory, monkeypatch,
):
    cid, map_data, _ = setup_map(client, model)
    monkeypatch.setattr(exams, "MAX_CANCELLATION_RECEIPTS", 1)
    pool = tuple(exams._locks)
    for course_id in range(cid + 100, cid + 200):
        response = client.post(f"/api/exam-requests/{key()}/cancel", json={
            "operation": "generate", "course_id": course_id, "map_id": map_data["id"],
        })
        assert response.status_code == 404
    bad_map = client.post(f"/api/exam-requests/{key()}/cancel", json={
        "operation": "generate", "course_id": cid, "map_id": map_data["id"] + 999,
    })
    assert bad_map.status_code == 404
    assert tuple(exams._locks) == pool  # no user-supplied IDs or new locks retained
    with db_factory() as db:
        assert db.scalar(select(func.count()).select_from(ExamRequest)) == 0
    # Rejections do not spend the owner's one allowed new cancellation.
    assert client.post(f"/api/exam-requests/{key()}/cancel", json={
        "operation": "generate", "course_id": cid, "map_id": map_data["id"],
    }).status_code == 200


def test_completed_outcome_wins_cancellation_and_map_delete_preserves_receipt(client, uploads, model):
    cid, map_data, _, _, exam, request_id = make_exam(client, model)
    response = client.post(f"/api/exam-requests/{request_id}/cancel", json={
        "operation": "generate", "course_id": cid, "map_id": map_data["id"],
    })
    assert response.json()["state"] == "completed" and response.json()["exam_id"] == exam["id"]
    assert client.delete(f"/api/maps/{map_data['id']}").status_code == 204
    assert client.get(f"/api/exams/{exam['id']}").status_code == 404
    assert client.get(f"/api/exam-requests/{request_id}").status_code == 410
    assert client.post(f"/api/maps/{map_data['id']}/exams", json={"request_id": request_id}).status_code == 410


def test_expired_pending_attempt_is_recoverable_and_cannot_commit(client, uploads, model, db_factory, monkeypatch):
    _, _, _, raw, exam, _ = make_exam(client, model)
    real_grade = exams.grade_exam
    request_id = key()

    def expire(*args, **kwargs):
        result = real_grade(*args, **kwargs)
        with db_factory() as db:
            row = db.scalar(select(ExamRequest).where(ExamRequest.request_id == request_id))
            row.lease_until = utcnow() - timedelta(seconds=1)
            db.commit()
        return result

    monkeypatch.setattr(exams, "grade_exam", expire)
    model.responses.append(grading(raw))
    assert submit(client, exam, request_id).status_code == 409
    receipt = client.get(f"/api/exam-requests/{request_id}").json()
    assert receipt["state"] == "failed"
    attempt = client.get(f"/api/exam-attempts/{receipt['attempt_id']}").json()
    assert attempt["results"] is None and attempt["answers"] == answers()


def test_limits_and_body_validation_precede_model_calls(client, uploads, model, monkeypatch):
    _, map_data, _, raw, exam, _ = make_exam(client, model)
    monkeypatch.setattr(exams, "MAX_EXAMS_PER_MAP", 1)
    calls = len(model.calls)
    assert client.post(f"/api/maps/{map_data['id']}/exams", json={"request_id": key()}).status_code == 422
    assert len(model.calls) == calls
    model.responses.append(grading(raw))
    assert submit(client, exam).status_code == 201
    monkeypatch.setattr(exams, "MAX_ATTEMPTS_PER_EXAM", 1)
    calls = len(model.calls)
    assert submit(client, exam).status_code == 422
    response = client.post(f"/api/maps/{map_data['id']}/exams", content=" " * (65 * 1024),
                           headers={"content-type": "application/json"})
    assert response.status_code == 413
    assert len(model.calls) == calls


def test_retake_saves_new_attempt_and_lists_are_paginated(client, uploads, model):
    _, _, _, raw, exam, _ = make_exam(client, model)
    model.responses.extend([grading(raw), grading(raw)])
    first, second = submit(client, exam).json(), submit(client, exam).json()
    assert first["id"] != second["id"]
    page = client.get(f"/api/exams/{exam['id']}/attempts?limit=1").json()
    assert page["items"][0]["id"] == second["id"] and page["next_cursor"] == second["id"]
    assert "answers" not in page["items"][0]
    tail = client.get(f"/api/exams/{exam['id']}/attempts?cursor={page['next_cursor']}").json()
    assert tail["items"][0]["id"] == first["id"] and tail["next_cursor"] is None


def test_duplicate_while_grading_is_pending_returns_receipt_without_another_call(
    client, uploads, model, monkeypatch,
):
    _, _, _, raw, exam, _ = make_exam(client, model)
    request_id = key()
    real_grade = exams.grade_exam

    def duplicate(*args, **kwargs):
        pending = submit(client, exam, request_id)
        assert pending.status_code == 202
        receipt = pending.json()
        assert receipt["state"] == "pending" and receipt["attempt_id"]
        recovered = client.get(f"/api/exam-attempts/{receipt['attempt_id']}").json()
        assert recovered["state"] == "pending" and recovered["results"] is None
        assert recovered["request_id"] == request_id and recovered["answers"] == answers()
        return real_grade(*args, **kwargs)

    monkeypatch.setattr(exams, "grade_exam", duplicate)
    model.responses.append(grading(raw))
    calls = len(model.calls)
    assert submit(client, exam, request_id).status_code == 201
    assert len(model.calls) == calls + 1


def test_cancellation_during_grading_fences_late_worker(client, uploads, model, monkeypatch):
    cid, map_data, _, raw, exam, _ = make_exam(client, model)
    request_id = key()
    real_grade = exams.grade_exam

    def cancel(*args, **kwargs):
        response = client.post(f"/api/exam-requests/{request_id}/cancel", json={
            "operation": "grade", "course_id": cid, "map_id": map_data["id"], "exam_id": exam["id"],
        })
        assert response.status_code == 200 and response.json()["state"] == "cancelled"
        return real_grade(*args, **kwargs)

    monkeypatch.setattr(exams, "grade_exam", cancel)
    model.responses.append(grading(raw))
    assert submit(client, exam, request_id).status_code == 409
    receipt = client.get(f"/api/exam-requests/{request_id}").json()
    assert receipt["state"] == "cancelled"
    attempt = client.get(f"/api/exam-attempts/{receipt['attempt_id']}").json()
    assert attempt["state"] == "cancelled" and attempt["results"] is None


def test_live_subset_and_all_deleted_sources_do_not_widen_exam_scope(client, uploads, model):
    cid, _, passages = setup_map(client, model)
    documents = client.get(f"/api/courses/{cid}/documents").json()
    selected = [d["id"] for d in documents[:2]]
    model.responses.append(two_node_map(*passages[:2]))
    subset = client.post(f"/api/courses/{cid}/maps", json={"document_ids": selected}).json()
    model.responses.append(draft(subset, passages))
    response = client.post(f"/api/maps/{subset['id']}/exams", json={"request_id": key()})
    assert response.status_code == 201, response.text
    sent = "".join(model.calls[-1].contents)
    assert "Virtual memory" not in sent and passages[2] not in sent
    for document_id in selected:
        assert client.delete(f"/api/documents/{document_id}").status_code == 204
    calls = len(model.calls)
    response = client.post(f"/api/maps/{subset['id']}/exams", json={"request_id": key()})
    assert response.status_code == 422
    assert len(model.calls) == calls
    # The unrelated surviving files remain in the course, but cannot rescue
    # a selected-source map whose evidence has all been deleted.
    assert len(client.get(f"/api/courses/{cid}/documents").json()) == 2


def test_generation_rechecks_sources_before_save(client, uploads, model, db_factory, monkeypatch):
    _, map_data, passages = setup_map(client, model)
    real_generate = exams.generate_exam

    def delete(*args, **kwargs):
        result = real_generate(*args, **kwargs)
        with db_factory() as db:
            db.delete(db.get(Passage, int(passages[1][1:])))
            db.commit()
        return result

    monkeypatch.setattr(exams, "generate_exam", delete)
    model.responses.append(draft(map_data, passages))
    request_id = key()
    response = client.post(f"/api/maps/{map_data['id']}/exams", json={"request_id": request_id})
    assert response.status_code == 409
    assert client.get(f"/api/exam-requests/{request_id}").json()["state"] == "failed"
    assert client.get(f"/api/maps/{map_data['id']}/exams").json()["items"] == []


def test_abstention_preserves_available_evidence_without_a_false_source_warning(client, uploads, model):
    _, _, _, raw, exam, _ = make_exam(client, model)
    reply = grading(raw)
    reply["judgments"] = [j for j in reply["judgments"] if j["question_id"] != "q2"]
    model.responses.append(reply)
    attempt = submit(client, exam).json()
    criterion = attempt["results"]["questions"][1]["criteria"][0]
    assert criterion["status"] == "untested" and criterion["reason"] == "assessment_unavailable"
    assert criterion["evidence_available"] and criterion["citation"] is None
    assert "evidence is unavailable" not in criterion["feedback"]
    assert attempt["grading_complete"] is False


def test_quota_refusal_does_not_persist_unbounded_answer_batches(client, uploads, model, db_factory, monkeypatch):
    from fastapi import HTTPException

    _, map_data, _, _, exam, _ = make_exam(client, model)

    def exhausted(*_):
        raise HTTPException(429, "Try later.")

    monkeypatch.setattr(exams, "spend_model_quota", exhausted)
    calls = len(model.calls)
    for _ in range(3):
        assert submit(client, exam).status_code == 429
        assert client.post(f"/api/maps/{map_data['id']}/exams", json={"request_id": key()}).status_code == 429
    with db_factory() as db:
        assert list(db.scalars(select(ExamAttempt))) == []
        assert len(list(db.scalars(select(ExamRequest)))) == 1  # original generation only
    assert len(model.calls) == calls


def test_chunked_body_stops_reading_at_the_limit():
    from fastapi import HTTPException, Request

    reads = 0

    async def receive():
        nonlocal reads
        reads += 1
        assert reads <= 3, "The oversized remainder must not be buffered."
        return {"type": "http.request", "body": b"x" * (32 * 1024), "more_body": True}

    request = Request({"type": "http", "method": "POST", "path": "/", "headers": []}, receive)
    with pytest.raises(HTTPException) as rejected:
        asyncio.run(exams.bounded_body(request))
    assert rejected.value.status_code == 413 and reads == 3
