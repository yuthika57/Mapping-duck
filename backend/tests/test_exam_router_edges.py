"""Edge cases of the exam routes that the main exam tests do not reach.

Covers the request-size guard, model and input failures while creating or
grading, replaying a request ID, the cancel endpoint's mismatch checks and
receipts whose exam or attempt has gone away.
"""

import asyncio
from datetime import timedelta
from uuid import uuid4

import pytest
from fastapi import HTTPException, Request
from sqlalchemy import select

from app.ai import MockModelClient, ModelError, ModelUnavailableError
from app.ai.exam import ExamInputError, ExamInputTooLarge
from app.auth.security import utcnow
from app.exams import router as exams
from app.main import app
from app.maps.router import model_client
from app.models import Exam, ExamAttempt, ExamRequest, User
from tests.test_exams import answers, draft, grading, make_exam, setup_map, submit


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


def receipt_row(db_factory, request_id):
    with db_factory() as db:
        row = db.scalar(select(ExamRequest).where(ExamRequest.request_id == request_id))
        db.expunge(row)
        return row


def fail_with(error):
    """A stand-in for a model step that always raises the given error."""

    def broken(*_args, **_kwargs):
        raise error

    return broken


def create(client, map_id, request_id=None):
    return client.post(
        f"/api/maps/{map_id}/exams", json={"request_id": request_id or key()}
    )


# --- The request-size guard -------------------------------------------------


def run_guard(headers, chunks=(b"{}",), body=None):
    """Run bounded_body on a raw request and return the request."""
    sent = list(chunks)

    async def receive():
        part = sent.pop(0) if sent else b""
        return {"type": "http.request", "body": part, "more_body": bool(sent)}

    request = Request(
        {"type": "http", "method": "POST", "path": "/", "headers": headers}, receive
    )
    if body is not None:
        request._body = body
    asyncio.run(exams.bounded_body(request))
    return request


def test_guard_ignores_a_content_length_that_is_not_a_number():
    request = run_guard([(b"content-length", b"lots")])
    assert request._body == b"{}"


def test_guard_rejects_a_declared_size_over_the_limit_without_reading():
    async def never():
        raise AssertionError("The body must not be read.")

    headers = [(b"content-length", str(exams.MAX_BODY_BYTES + 1).encode())]
    request = Request(
        {"type": "http", "method": "POST", "path": "/", "headers": headers}, never
    )
    with pytest.raises(HTTPException) as rejected:
        asyncio.run(exams.bounded_body(request))
    assert rejected.value.status_code == 413
    assert "under 2,000 characters" in rejected.value.detail


def test_guard_accepts_a_body_exactly_at_the_limit():
    exact = b"x" * exams.MAX_BODY_BYTES
    request = run_guard([], chunks=(exact[:1000], exact[1000:]))
    assert len(request._body) == exams.MAX_BODY_BYTES


def test_guard_rejects_a_body_one_byte_over_in_pieces():
    with pytest.raises(HTTPException) as rejected:
        run_guard([], chunks=(b"x" * exams.MAX_BODY_BYTES, b"x"))
    assert rejected.value.status_code == 413


def test_guard_checks_a_body_that_was_already_read():
    with pytest.raises(HTTPException) as rejected:
        run_guard([], body=b"x" * (exams.MAX_BODY_BYTES + 1))
    assert rejected.value.status_code == 413


def test_guard_passes_a_small_body_that_was_already_read():
    request = run_guard([], body=b'{"ok": true}')
    assert request._body == b'{"ok": true}'


def test_guard_stores_an_empty_stream_as_empty_bytes():
    request = run_guard([], chunks=())
    assert request._body == b""


# --- Body validation ----------------------------------------------------------


def test_unknown_fields_are_rejected(client, uploads, model):
    _, map_data, _ = setup_map(client, model)
    response = client.post(
        f"/api/maps/{map_data['id']}/exams",
        json={"request_id": key(), "difficulty": "hard"},
    )
    assert response.status_code == 422


def test_request_id_must_be_a_uuid(client, uploads, model):
    _, map_data, _ = setup_map(client, model)
    response = client.post(
        f"/api/maps/{map_data['id']}/exams", json={"request_id": "abc"}
    )
    assert response.status_code == 422


@pytest.mark.parametrize(
    "change",
    [
        lambda items: items[:2],
        lambda items: [*items, {"question_id": "q4", "text": "Extra."}],
        lambda items: [{**items[0], "question_id": ""}, *items[1:]],
        lambda items: [{**items[0], "question_id": "q" * 21}, *items[1:]],
        lambda items: [{**items[0], "text": "x" * 2001}, *items[1:]],
        lambda items: [{**items[0], "note": "hi"}, *items[1:]],
    ],
    ids=[
        "two answers",
        "four answers",
        "empty id",
        "long id",
        "long text",
        "extra field",
    ],
)
def test_bad_answer_batches_are_rejected_before_the_model(
    client, uploads, model, change
):
    _, _, _, _, exam, _ = make_exam(client, model)
    calls = len(model.calls)
    assert submit(client, exam, value=change(answers())).status_code == 422
    assert len(model.calls) == calls


def test_answers_are_trimmed_before_saving(client, uploads, model):
    _, _, _, raw, exam, _ = make_exam(client, model)
    padded = [{**item, "text": f"   {item['text']}\n"} for item in answers()]
    model.responses.append(grading(raw))
    response = submit(client, exam, value=padded)
    assert response.status_code == 201
    assert response.json()["answers"] == answers()


def test_answer_order_does_not_change_the_saved_order(client, uploads, model):
    _, _, _, raw, exam, _ = make_exam(client, model)
    model.responses.append(grading(raw))
    response = submit(client, exam, value=list(reversed(answers())))
    assert [a["question_id"] for a in response.json()["answers"]] == ["q1", "q2", "q3"]


@pytest.mark.parametrize(
    "path",
    [
        "/api/exams/1",
        "/api/exams/1/attempts",
        "/api/exam-attempts/1",
        f"/api/exam-requests/{uuid4()}",
        "/api/maps/1/exams",
    ],
)
def test_exam_reads_need_a_signed_in_user(client, path):
    assert client.get(path).status_code == 401


# --- Failures while creating an exam -------------------------------------------


def test_material_too_large_for_an_exam_is_a_413_before_any_receipt(
    client,
    uploads,
    model,
    monkeypatch,
    db_factory,
):
    _, map_data, _ = setup_map(client, model)

    def too_big(*_args, **_kwargs):
        raise ExamInputTooLarge("too long")

    monkeypatch.setattr(exams, "prepare_generation", too_big)
    response = create(client, map_data["id"])
    assert response.status_code == 413
    assert (
        response.json()["detail"]
        == "The selected exam material is too large. Use a smaller saved map."
    )
    with db_factory() as db:
        assert db.scalars(select(ExamRequest)).first() is None


def test_other_input_problems_show_their_own_message(
    client, uploads, model, monkeypatch
):
    _, map_data, _ = setup_map(client, model)

    def unusable(*_args, **_kwargs):
        raise ExamInputError("This map has no concepts to ask about.")

    monkeypatch.setattr(exams, "prepare_generation", unusable)
    response = create(client, map_data["id"])
    assert response.status_code == 422
    assert response.json()["detail"] == "This map has no concepts to ask about."


@pytest.mark.parametrize(
    ("error", "status"),
    [
        (ModelUnavailableError("down"), 503),
        (ModelError("bad json"), 502),
    ],
)
def test_model_failure_while_creating_fails_the_receipt(
    client,
    uploads,
    model,
    monkeypatch,
    error,
    status,
):
    _, map_data, _ = setup_map(client, model)

    def broken(*_args, **_kwargs):
        raise error

    monkeypatch.setattr(exams, "generate_exam", broken)
    request_id = key()
    response = create(client, map_data["id"], request_id)
    assert response.status_code == status
    message = (
        "Exam creation is unavailable. Check the saved request before trying again."
    )
    assert response.json()["detail"] == message
    receipt = client.get(f"/api/exam-requests/{request_id}").json()
    assert receipt["state"] == "failed" and receipt["error"] == message
    # Creating errors are never offered as a grading retry.
    assert receipt["error_code"] is None


def test_model_draft_too_large_after_the_call_is_a_413(
    client, uploads, model, monkeypatch
):
    _, map_data, _ = setup_map(client, model)

    def oversize(*_args, **_kwargs):
        raise ExamInputTooLarge("draft too long")

    monkeypatch.setattr(exams, "generate_exam", oversize)
    request_id = key()
    assert create(client, map_data["id"], request_id).status_code == 413
    assert client.get(f"/api/exam-requests/{request_id}").json()["state"] == "failed"


def test_a_failed_request_id_cannot_be_reused(client, uploads, model, monkeypatch):
    _, map_data, _ = setup_map(client, model)
    monkeypatch.setattr(
        exams, "generate_exam", fail_with(ModelUnavailableError("down"))
    )
    request_id = key()
    create(client, map_data["id"], request_id)
    again = create(client, map_data["id"], request_id)
    assert again.status_code == 409
    assert (
        again.json()["detail"]
        == "Exam creation is unavailable. Check the saved request before trying again."
    )


def test_a_fresh_request_after_a_failure_works(client, uploads, model, monkeypatch):
    _, map_data, passages = setup_map(client, model)
    real = exams.generate_exam
    monkeypatch.setattr(
        exams, "generate_exam", fail_with(ModelUnavailableError("down"))
    )
    assert create(client, map_data["id"]).status_code == 503
    monkeypatch.setattr(exams, "generate_exam", real)
    model.responses.append(draft(map_data, passages))
    assert create(client, map_data["id"]).status_code == 201


def test_creating_for_a_missing_map_is_a_404(client, uploads, model):
    _, map_data, _ = setup_map(client, model)
    assert create(client, map_data["id"] + 500).status_code == 404


# --- Replaying a request ID ------------------------------------------------------


def test_replaying_a_finished_creation_returns_the_same_exam(client, uploads, model):
    _, map_data, _, _, exam, request_id = make_exam(client, model)
    calls = len(model.calls)
    again = create(client, map_data["id"], request_id)
    assert again.status_code == 200
    assert again.json()["id"] == exam["id"]
    assert len(model.calls) == calls


def test_reusing_an_id_for_another_map_is_refused(client, uploads, model):
    _, map_data, _, _, _, request_id = make_exam(client, model)
    # The receipt is found first, so the other map does not even need to exist.
    response = create(client, map_data["id"] + 77, request_id)
    assert response.status_code == 409
    assert (
        response.json()["detail"]
        == "This request ID was already used for different exam input."
    )


def test_reusing_a_creation_id_for_grading_is_refused(client, uploads, model):
    _, _, _, _, exam, request_id = make_exam(client, model)
    response = submit(client, exam, request_id)
    assert response.status_code == 409
    assert "different exam input" in response.json()["detail"]


def test_replaying_a_grade_with_other_answers_is_refused(client, uploads, model):
    _, _, _, raw, exam, _ = make_exam(client, model)
    model.responses.append(grading(raw))
    request_id = key()
    assert submit(client, exam, request_id).status_code == 201
    changed = [{**answers()[0], "text": "Something else."}, *answers()[1:]]
    assert submit(client, exam, request_id, changed).status_code == 409


def test_replaying_a_finished_grade_returns_the_same_attempt(client, uploads, model):
    _, _, _, raw, exam, _ = make_exam(client, model)
    model.responses.append(grading(raw))
    request_id = key()
    first = submit(client, exam, request_id).json()
    calls = len(model.calls)
    again = submit(client, exam, request_id)
    assert again.status_code == 200
    assert again.json()["id"] == first["id"]
    assert again.json()["request_id"] == request_id
    assert len(model.calls) == calls


def add_pending(db_factory, map_data, course_id, request_id, *, lease):
    """A creation receipt still marked as running, as if a worker were busy."""
    with db_factory() as db:
        owner = db.scalar(select(User.id))
        db.add(
            ExamRequest(
                user_id=owner,
                course_id=course_id,
                map_id=map_data["id"],
                request_id=request_id,
                operation="generate",
                state="pending",
                lease_token=key(),
                lease_until=utcnow() + lease,
                digest=exams._digest(
                    {"operation": "generate", "map_id": map_data["id"]}
                ),
            )
        )
        db.commit()


def test_replaying_a_running_creation_answers_202_with_the_receipt(
    client, uploads, model, db_factory
):
    cid, map_data, _ = setup_map(client, model)
    request_id = key()
    add_pending(db_factory, map_data, cid, request_id, lease=timedelta(minutes=5))
    calls = len(model.calls)
    response = create(client, map_data["id"], request_id)
    assert response.status_code == 202
    assert response.json()["state"] == "pending"
    assert response.json()["request_id"] == request_id
    assert len(model.calls) == calls


def test_a_running_creation_past_its_lease_is_failed_on_replay(
    client, uploads, model, db_factory
):
    cid, map_data, _ = setup_map(client, model)
    request_id = key()
    add_pending(db_factory, map_data, cid, request_id, lease=-timedelta(seconds=1))
    response = create(client, map_data["id"], request_id)
    assert response.status_code == 409
    assert "expired" in response.json()["detail"]
    assert receipt_row(db_factory, request_id).state == "failed"


def test_reading_an_expired_receipt_marks_it_failed(client, uploads, model, db_factory):
    cid, map_data, _ = setup_map(client, model)
    request_id = key()
    add_pending(db_factory, map_data, cid, request_id, lease=-timedelta(seconds=1))
    receipt = client.get(f"/api/exam-requests/{request_id}").json()
    assert receipt["state"] == "failed"
    assert receipt["error"].startswith("This exam request expired.")


def test_a_new_creation_expires_old_running_ones_in_the_course(
    client, uploads, model, db_factory
):
    cid, map_data, passages = setup_map(client, model)
    stale = key()
    add_pending(db_factory, map_data, cid, stale, lease=-timedelta(seconds=1))
    model.responses.append(draft(map_data, passages))
    assert create(client, map_data["id"]).status_code == 201
    assert receipt_row(db_factory, stale).state == "failed"


# --- Failures while grading ---------------------------------------------------------


def test_answers_too_long_to_grade_are_a_413_before_any_attempt(
    client,
    uploads,
    model,
    monkeypatch,
    db_factory,
):
    _, _, _, _, exam, _ = make_exam(client, model)

    def too_big(*_args, **_kwargs):
        raise ExamInputTooLarge("too long")

    monkeypatch.setattr(exams, "prepare_grading", too_big)
    assert submit(client, exam).status_code == 413
    with db_factory() as db:
        assert db.scalars(select(ExamAttempt)).first() is None


@pytest.mark.parametrize(
    ("error", "status"),
    [
        (ModelUnavailableError("down"), 503),
        (ModelError("bad json"), 502),
    ],
)
def test_model_failure_while_grading_keeps_the_answers(
    client,
    uploads,
    model,
    monkeypatch,
    error,
    status,
):
    _, _, _, _, exam, _ = make_exam(client, model)

    def broken(*_args, **_kwargs):
        raise error

    monkeypatch.setattr(exams, "grade_exam", broken)
    request_id = key()
    response = submit(client, exam, request_id)
    assert response.status_code == status
    assert response.json()["detail"] == exams.GRADING_UNAVAILABLE
    receipt = client.get(f"/api/exam-requests/{request_id}").json()
    assert receipt["state"] == "failed"
    assert receipt["error_code"] == "grading_unavailable"
    attempt = client.get(f"/api/exam-attempts/{receipt['attempt_id']}").json()
    assert attempt["state"] == "failed"
    assert attempt["answers"] == answers()
    assert attempt["results"] is None


def test_unusable_grading_output_is_reported_as_an_input_error(
    client, uploads, model, monkeypatch
):
    _, _, _, _, exam, _ = make_exam(client, model)

    def unusable(*_args, **_kwargs):
        raise ExamInputError("The grade did not cite the rubric.")

    monkeypatch.setattr(exams, "grade_exam", unusable)
    request_id = key()
    response = submit(client, exam, request_id)
    assert response.status_code == 422
    assert response.json()["detail"] == "The grade did not cite the rubric."
    # Saved as the generic grading message so the student can retry.
    assert (
        client.get(f"/api/exam-requests/{request_id}").json()["error_code"]
        == "grading_unavailable"
    )


def test_grading_a_missing_exam_is_a_404(client, uploads, model):
    _, _, _, _, exam, _ = make_exam(client, model)
    assert submit(client, {"id": exam["id"] + 99}).status_code == 404


# --- Reading attempts and receipts ---------------------------------------------


def test_unknown_receipt_and_attempt_are_404(client, uploads, model):
    setup_map(client, model)
    assert client.get(f"/api/exam-requests/{key()}").status_code == 404
    assert (
        client.get("/api/exam-attempts/9999").json()["detail"]
        == "Exam attempt not found."
    )


def test_a_running_attempt_without_a_receipt_is_still_readable(
    client, uploads, model, db_factory
):
    _, _, _, _, exam, _ = make_exam(client, model)
    with db_factory() as db:
        owner = db.scalar(select(Exam.user_id))
        attempt = ExamAttempt(
            user_id=owner,
            exam_id=exam["id"],
            state="pending",
            answers=answers(),
            grading_complete=False,
            version="test",
        )
        db.add(attempt)
        db.commit()
        attempt_id = attempt.id
    response = client.get(f"/api/exam-attempts/{attempt_id}")
    assert response.status_code == 200
    assert response.json()["state"] == "pending"
    assert response.json()["request_id"] is None
    assert response.json()["results"] is None


def test_a_receipt_whose_attempt_was_deleted_is_gone(
    client, uploads, model, db_factory
):
    _, _, _, raw, exam, _ = make_exam(client, model)
    model.responses.append(grading(raw))
    request_id = key()
    attempt_id = submit(client, exam, request_id).json()["id"]
    with db_factory() as db:
        db.delete(db.get(ExamAttempt, attempt_id))
        db.commit()
    response = client.get(f"/api/exam-requests/{request_id}")
    assert response.status_code == 410
    assert response.json()["detail"] == "The saved exam attempt was deleted."


def test_a_receipt_whose_exam_was_deleted_is_gone(client, uploads, model, db_factory):
    _, _, _, _, exam, request_id = make_exam(client, model)
    with db_factory() as db:
        db.delete(db.get(Exam, exam["id"]))
        db.commit()
    response = client.get(f"/api/exam-requests/{request_id}")
    assert response.status_code == 410
    assert response.json()["detail"] == "The map or exam for this request was deleted."


@pytest.mark.parametrize(
    "query", ["limit=0", "limit=51", "cursor=0", "cursor=-3", "limit=x"]
)
def test_list_paging_values_are_checked(client, uploads, model, query):
    _, map_data, _, _, exam, _ = make_exam(client, model)
    assert client.get(f"/api/maps/{map_data['id']}/exams?{query}").status_code == 422
    assert client.get(f"/api/exams/{exam['id']}/attempts?{query}").status_code == 422


def test_lists_for_missing_map_or_exam_are_404(client, uploads, model):
    _, map_data, _, _, exam, _ = make_exam(client, model)
    assert client.get(f"/api/maps/{map_data['id'] + 9}/exams").status_code == 404
    assert client.get(f"/api/exams/{exam['id'] + 9}/attempts").status_code == 404


def test_exam_list_counts_only_finished_attempts(client, uploads, model, monkeypatch):
    _, map_data, _, raw, exam, _ = make_exam(client, model)
    model.responses.append(grading(raw))
    assert submit(client, exam).status_code == 201
    monkeypatch.setattr(exams, "grade_exam", fail_with(ModelError("bad")))
    assert submit(client, exam).status_code == 502
    items = client.get(f"/api/maps/{map_data['id']}/exams").json()["items"]
    assert items[0]["attempt_count"] == 1


# --- Cancelling ------------------------------------------------------------------


def cancel(client, request_id, **body):
    return client.post(f"/api/exam-requests/{request_id}/cancel", json=body)


def test_cancel_with_the_wrong_map_for_an_existing_request_is_404(
    client, uploads, model
):
    cid, map_data, _, _, _, request_id = make_exam(client, model)
    response = cancel(
        client,
        request_id,
        operation="generate",
        course_id=cid,
        map_id=map_data["id"] + 1,
    )
    assert response.status_code == 404
    assert response.json()["detail"] == "Exam request not found."


def test_cancel_with_the_wrong_operation_for_an_existing_request_is_404(
    client, uploads, model
):
    cid, map_data, _, _, exam, request_id = make_exam(client, model)
    response = cancel(
        client,
        request_id,
        operation="grade",
        course_id=cid,
        map_id=map_data["id"],
        exam_id=exam["id"],
    )
    assert response.status_code == 404


def test_cancel_grade_naming_another_exam_is_404(client, uploads, model):
    cid, map_data, _, raw, exam, _ = make_exam(client, model)
    model.responses.append(grading(raw))
    request_id = key()
    submit(client, exam, request_id)
    response = cancel(
        client,
        request_id,
        operation="grade",
        course_id=cid,
        map_id=map_data["id"],
        exam_id=exam["id"] + 1,
    )
    assert response.status_code == 404


def test_cancel_a_finished_grade_keeps_it_completed(client, uploads, model):
    cid, map_data, _, raw, exam, _ = make_exam(client, model)
    model.responses.append(grading(raw))
    request_id = key()
    attempt = submit(client, exam, request_id).json()
    response = cancel(
        client,
        request_id,
        operation="grade",
        course_id=cid,
        map_id=map_data["id"],
        exam_id=exam["id"],
    )
    assert response.status_code == 200
    assert response.json()["state"] == "completed"
    assert response.json()["attempt_id"] == attempt["id"]


def test_new_grade_cancel_for_an_unknown_exam_is_404(
    client, uploads, model, db_factory
):
    cid, map_data, _ = setup_map(client, model)
    response = cancel(
        client,
        key(),
        operation="grade",
        course_id=cid,
        map_id=map_data["id"],
        exam_id=4242,
    )
    assert response.status_code == 404
    with db_factory() as db:
        assert db.scalars(select(ExamRequest)).first() is None


def test_new_grade_cancel_must_name_an_exam(client, uploads, model):
    cid, map_data, _ = setup_map(client, model)
    response = cancel(
        client, key(), operation="grade", course_id=cid, map_id=map_data["id"]
    )
    assert response.status_code == 404


def test_new_creation_cancel_cannot_name_an_exam(client, uploads, model):
    cid, map_data, _, _, exam, _ = make_exam(client, model)
    response = cancel(
        client,
        key(),
        operation="generate",
        course_id=cid,
        map_id=map_data["id"],
        exam_id=exam["id"],
    )
    assert response.status_code == 422
    assert response.json()["detail"] == "An exam creation request cannot name an exam."


def test_new_cancel_for_a_map_in_another_course_is_404(client, uploads, model):
    _, map_data, _ = setup_map(client, model)
    other = client.post("/api/courses", json={"name": "Databases"}).json()["id"]
    response = cancel(
        client, key(), operation="generate", course_id=other, map_id=map_data["id"]
    )
    assert response.status_code == 404
    assert response.json()["detail"] == "Map not found."


def test_new_grade_cancel_saves_a_tombstone_that_blocks_grading(client, uploads, model):
    cid, map_data, _, _, exam, _ = make_exam(client, model)
    request_id = key()
    response = cancel(
        client,
        request_id,
        operation="grade",
        course_id=cid,
        map_id=map_data["id"],
        exam_id=exam["id"],
    )
    assert response.status_code == 200
    assert response.json() == {
        "request_id": request_id,
        "operation": "grade",
        "state": "cancelled",
        "map_id": map_data["id"],
        "course_id": cid,
        "exam_id": exam["id"],
        "attempt_id": None,
        "error": "This exam request was cancelled.",
        "error_code": None,
    }
    calls = len(model.calls)
    late = submit(client, exam, request_id)
    assert late.status_code == 409
    assert (
        late.json()["detail"]
        == "This request was cancelled. Start a new exam action explicitly."
    )
    assert len(model.calls) == calls


def test_cancel_a_running_grade_marks_its_attempt_cancelled(
    client, uploads, model, db_factory
):
    cid, map_data, _, _, exam, _ = make_exam(client, model)
    request_id = key()
    with db_factory() as db:
        owner = db.scalar(select(Exam.user_id))
        attempt = ExamAttempt(
            user_id=owner,
            exam_id=exam["id"],
            state="pending",
            answers=answers(),
            grading_complete=False,
            version="test",
        )
        db.add(attempt)
        db.flush()
        db.add(
            ExamRequest(
                user_id=owner,
                course_id=cid,
                map_id=map_data["id"],
                exam_id=exam["id"],
                attempt_id=attempt.id,
                request_id=request_id,
                operation="grade",
                state="pending",
                lease_token=key(),
                lease_until=utcnow() + timedelta(minutes=5),
                digest="d" * 64,
            )
        )
        db.commit()
        attempt_id = attempt.id
    response = cancel(
        client,
        request_id,
        operation="grade",
        course_id=cid,
        map_id=map_data["id"],
        exam_id=exam["id"],
    )
    assert response.json()["state"] == "cancelled"
    assert client.get(f"/api/exam-attempts/{attempt_id}").json()["state"] == "cancelled"


def test_cancel_body_is_validated(client, uploads, model):
    cid, map_data, _ = setup_map(client, model)
    good = {"operation": "generate", "course_id": cid, "map_id": map_data["id"]}
    for bad in (
        {**good, "operation": "delete"},
        {**good, "course_id": 0},
        {**good, "map_id": -1},
        {**good, "extra": 1},
        {"operation": "generate"},
    ):
        assert cancel(client, key(), **bad).status_code == 422
