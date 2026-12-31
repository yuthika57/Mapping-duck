"""Source-backed exams with durable, owner-scoped write recovery.

No exam event enters Notebook: assessments are limited to their saved criteria.
The model is acquired lazily after input, ownership, receipt and capacity checks.
"""

from __future__ import annotations

import copy
import hashlib
import json
import math
import threading
from contextlib import contextmanager
from datetime import timedelta
from typing import Annotated, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError

from app.ai import ModelError, ModelUnavailableError
from app.ai.exam import (
    ExamInputError,
    ExamInputTooLarge,
    generate_exam,
    grade_exam,
    prepare_generation,
    prepare_grading,
)
from app.auth.deps import CurrentUser, DbSession
from app.auth.ratelimit import (
    COST_EXAM_GENERATION,
    COST_EXAM_GRADING,
    spend_model_quota,
)
from app.auth.security import utcnow
from app.maps.router import _own_map, map_passages, model_client
from app.models import (
    Course,
    CourseMap,
    Exam,
    ExamAttempt,
    ExamCitation,
    ExamQuestion,
    ExamRequest,
    Passage,
    User,
)

VERSION = "exam-v1"
MAX_EXAMS_PER_MAP = 10
MAX_ATTEMPTS_PER_EXAM = 20
LEASE_SECONDS = 90
MAX_BODY_BYTES = 64 * 1024
MAX_CANCELLATION_RECEIPTS = 30
CANCELLATION_WINDOW_SECONDS = 10 * 60
# SQLite does not implement FOR UPDATE. Serialize each owner's short in-process
# transactions, including cross-course cancellation limits. Database row locks
# and the unique key remain authoritative across MySQL workers. Fixed stripes
# retain no user/course IDs; collisions only serialize independent transactions.
LOCK_STRIPES = 64
_locks = tuple(threading.RLock() for _ in range(LOCK_STRIPES))


class ExamRoute(APIRoute):
    """Bound bytes before FastAPI parses JSON, including malformed payloads."""

    def get_route_handler(self):
        handler = super().get_route_handler()

        async def checked(request):
            if request.method == "POST":
                await bounded_body(request)
            return await handler(request)

        return checked


router = APIRouter(prefix="/api", tags=["exams"], route_class=ExamRoute)


class StrictInput(BaseModel):
    model_config = ConfigDict(extra="forbid")


class CreateIn(StrictInput):
    request_id: UUID


class AnswerIn(StrictInput):
    question_id: str = Field(min_length=1, max_length=20)
    text: str = Field(max_length=2000)

    @field_validator("text")
    @classmethod
    def nonblank(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Answer all three questions before submitting.")
        return value


class AttemptIn(CreateIn):
    answers: list[AnswerIn] = Field(min_length=3, max_length=3)


class CancelIn(StrictInput):
    operation: Literal["generate", "grade"]
    course_id: int = Field(gt=0)
    map_id: int = Field(gt=0)
    exam_id: int | None = Field(default=None, gt=0)


async def bounded_body(request: Request) -> None:
    message = "The exam request is too large. Keep each answer under 2,000 characters."
    try:
        declared = int(request.headers.get("content-length", "0"))
    except ValueError:
        declared = 0
    if declared > MAX_BODY_BYTES:
        raise HTTPException(413, message)
    if hasattr(request, "_body"):
        if len(await request.body()) > MAX_BODY_BYTES:
            raise HTTPException(413, message)
        return
    # Bound chunked bodies too, before JSON parsing or buffering the remainder.
    buffered = bytearray()
    async for chunk in request.stream():
        if len(buffered) + len(chunk) > MAX_BODY_BYTES:
            raise HTTPException(413, message)
        buffered.extend(chunk)
    request._body = bytes(buffered)


BodyLimit = Annotated[None, Depends(bounded_body)]



# The one stored message for a grading request whose model call failed. Receipts
# report it to clients as error_code "grading_unavailable" (see _receipt_out).
GRADING_UNAVAILABLE = (
    "Exam grading is unavailable. Nothing was scored and your answers are saved; "
    "retry grading when ready. Each retry uses one unit of your model budget."
)

def _digest(value) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def _model(request: Request):
    # Honor the existing mock dependency without eagerly invoking the provider
    # on reads, duplicates or rejected input.
    return request.app.dependency_overrides.get(model_client, model_client)()


@contextmanager
def _locked(db, user_id, course_id, *, lock_owner=False):
    with _locks[user_id % LOCK_STRIPES]:
        # Authentication/lookup reads may already have established a MySQL
        # REPEATABLE READ snapshot. Start fresh before waiting on the course
        # lock, or capacity/receipt queries could miss the preceding commit.
        db.rollback()
        course = db.scalar(select(Course.id).where(
            Course.id == course_id, Course.user_id == user_id,
        ).with_for_update())
        if course is None:
            db.rollback()
            raise HTTPException(404, "Course not found.")
        try:
            # Cancellation quotas span courses. Acquire this unique row lock
            # before ANY consistent read can create a REPEATABLE READ snapshot.
            # Scalar locking reads above/below cannot trigger ORM eager loads.
            if lock_owner and db.scalar(select(User.id).where(
                User.id == user_id,
            ).with_for_update()) is None:
                raise HTTPException(404, "Account not found.")
            yield
        finally:
            # Every write path commits explicitly; read/rejection paths must
            # release their locks too. Never retain a transaction over AI work.
            db.rollback()


def _bound_cancellation_creation(db, user_id):
    """Rate-limit new tombstones, never reads or existing-request cancellation.

    Requires _locked(..., lock_owner=True): its owner lock is acquired before
    the transaction's first consistent read, so this snapshot includes the
    preceding owner's commit even after waiting on another course's request.
    Do not lock the receipt range: different owners can share an empty-index
    gap, then deadlock while both insert into it (MySQL error 1213).
    """
    now = utcnow()
    recent = list(db.scalars(select(ExamRequest.created_at).where(
        ExamRequest.user_id == user_id,
        ExamRequest.digest.is_(None),
        ExamRequest.state == "cancelled",
        ExamRequest.created_at > now - timedelta(seconds=CANCELLATION_WINDOW_SECONDS),
    ).order_by(ExamRequest.created_at.desc(), ExamRequest.id.desc())
      .limit(MAX_CANCELLATION_RECEIPTS)))
    if len(recent) >= MAX_CANCELLATION_RECEIPTS:
        retry_after = max(1, math.ceil((
            recent[-1] + timedelta(seconds=CANCELLATION_WINDOW_SECONDS) - now
        ).total_seconds()))
        raise HTTPException(
            429,
            "Too many new exam cancellations. Check saved request status or try "
            f"this cancellation again in {retry_after} seconds. Existing requests "
            "can still be recovered or cancelled.",
            headers={"Retry-After": str(retry_after)},
        )


def _own_exam(db, user_id, exam_id, *, lock=False):
    query = select(Exam).where(Exam.id == exam_id, Exam.user_id == user_id)
    if lock:
        query = query.with_for_update().execution_options(populate_existing=True)
    exam = db.scalar(query)
    if exam is None:
        raise HTTPException(404, "Exam not found.")
    return exam


def _receipt(db, user_id, request_id):
    return db.scalar(select(ExamRequest).where(
        ExamRequest.user_id == user_id, ExamRequest.request_id == str(request_id),
    ).execution_options(populate_existing=True))


def _expire(db, receipt):
    if receipt.state == "pending" and receipt.lease_until <= utcnow():
        receipt.state, receipt.lease_token = "failed", None
        receipt.error = "This exam request expired. Your accepted answers are saved; try again explicitly."
        attempt = db.get(ExamAttempt, receipt.attempt_id) if receipt.attempt_id else None
        if attempt is not None and attempt.state == "pending":
            attempt.state = "failed"


def _expire_course(db, user_id, course_id):
    for receipt in db.scalars(select(ExamRequest).where(
        ExamRequest.user_id == user_id, ExamRequest.course_id == course_id,
        ExamRequest.state == "pending",
    )):
        _expire(db, receipt)
    db.flush()


def _receipt_out(db, receipt):
    # IDs deliberately survive parent deletion, but only this owner can look up
    # the receipt. Never re-create an outcome whose map/result was deleted.
    present = db.scalar(select(CourseMap.id).where(
        CourseMap.id == receipt.map_id, CourseMap.user_id == receipt.user_id,
    ))
    if present is None or (receipt.exam_id and db.get(Exam, receipt.exam_id) is None):
        raise HTTPException(410, "The map or exam for this request was deleted.")
    if receipt.attempt_id and db.get(ExamAttempt, receipt.attempt_id) is None:
        raise HTTPException(410, "The saved exam attempt was deleted.")
    out = {key: getattr(receipt, key) for key in (
        "request_id", "operation", "state", "map_id", "course_id", "exam_id", "attempt_id", "error",
    )}
    # Clients decide whether to offer "Retry grading" from this code, never from
    # the wording of `error`, so the message can be reworded safely.
    out["error_code"] = (
        "grading_unavailable"
        if receipt.operation == "grade" and receipt.state == "failed" and receipt.error == GRADING_UNAVAILABLE
        else None
    )
    return out


def _inventory(record):
    def citations(rows):
        return [{"passage_id": f"p{c.passage_id}", "quote": c.quote} for c in rows]

    nodes = [{
        "id": f"node:{n.key}", "kind": "concept", "node_id": n.key, "label": n.label,
        "summary": n.summary, "confidence": n.confidence, "check_this": n.check_this,
        "citations": citations(n.citations),
    } for n in record.nodes]
    edges = [{
        "id": f"edge:{e.id}", "kind": "relationship", "edge_id": e.id,
        "label": f"{e.source.label} {e.relation} {e.target.label}",
        "source": e.source.key, "target": e.target.key,
        "source_label": e.source.label, "target_label": e.target.label,
        "relation": e.relation, "confidence": e.confidence,
        "check_this": e.source.check_this or e.target.check_this,
        "citations": citations(e.citations),
    } for e in record.edges]
    return nodes + edges


def _evidence(db, exam, *, lock=False):
    record = _own_map(db, exam.user_id, exam.map_id)
    allowed = map_passages(db, record)
    query = select(Passage).where(
        Passage.user_id == exam.user_id, Passage.course_id == exam.course_id,
        Passage.id.in_([int(pid[1:]) for pid in exam.evidence]),
    )
    if lock:
        query = query.with_for_update().execution_options(populate_existing=True)
    rows = {p.public_id: p for p in db.scalars(query)}
    valid = {pid: p for pid, p in rows.items()
             if pid in allowed and _digest(p.text) == exam.evidence[pid]}
    return valid


def _questions(exam):
    out = []
    for q in exam.questions:
        cites = {c.criterion_key: c for c in q.citations}
        criteria = copy.deepcopy(q.criteria)
        for criterion in criteria:
            c = cites[criterion["id"]]
            criterion["citation"] = {"passage_id": f"p{c.passage_id}", "quote": c.quote}
        out.append({"id": q.key, "position": q.position, "prompt": q.prompt, "criteria": criteria})
    return out


def _exam_out(db, exam):
    return {
        "id": exam.id, "map_id": exam.map_id, "course_id": exam.course_id,
        "created_at": exam.created_at,
        "evidence_available": len(_evidence(db, exam)) == len(exam.evidence),
        "questions": [{"id": q.key, "position": q.position, "prompt": q.prompt}
                      for q in exam.questions],
    }


def _attempt_out(db, exam, attempt):
    request_id = db.scalar(select(ExamRequest.request_id).where(
        ExamRequest.user_id == attempt.user_id, ExamRequest.attempt_id == attempt.id,
    ))
    results = copy.deepcopy(attempt.results) if attempt.state == "completed" else None
    if results:
        live = _evidence(db, exam)
        rubric_sources = {(q.key, c.criterion_key): c.passage_id
                          for q in exam.questions for c in q.citations}
        # Revalidate every evidence read. JSON history never makes a deleted
        # passage or its source-derived feedback visible again.
        for question in results["questions"]:
            for criterion in question["criteria"]:
                source = criterion.get("citation")
                source_id = rubric_sources.get((question["question_id"], criterion["id"]))
                passage = live.get(f"p{source_id}") if source_id else None
                criterion["evidence_available"] = passage is not None
                if passage is not None:
                    # An abstention has no displayed judgment citation, but
                    # its rubric evidence can still be available.
                    if source:
                        source["location"] = passage.location
                else:
                    criterion["citation"] = None
                    criterion["expected"] = ""
                    criterion["feedback"] = (
                        "The original evidence is unavailable. This is the saved historical assessment."
                        if criterion["status"] != "untested"
                        else "This criterion could not be assessed reliably."
                    )
    return {
        "id": attempt.id, "exam_id": exam.id, "map_id": exam.map_id,
        "request_id": request_id,
        "course_id": exam.course_id, "state": attempt.state, "answers": attempt.answers,
        "created_at": attempt.created_at, "completed_at": attempt.completed_at,
        "grading_complete": attempt.grading_complete, "results": results,
    }


def _replay(db, receipt, digest, response):
    _expire(db, receipt)
    db.commit()
    context = _receipt_out(db, receipt)
    if receipt.state == "cancelled":
        raise HTTPException(409, "This request was cancelled. Start a new exam action explicitly.")
    if receipt.digest != digest:
        raise HTTPException(409, "This request ID was already used for different exam input.")
    if receipt.state == "failed":
        raise HTTPException(409, receipt.error or "This request failed. Start a new action explicitly.")
    if receipt.state == "pending":
        response.status_code = 202
        return context
    response.status_code = 200
    exam = _own_exam(db, receipt.user_id, receipt.exam_id)
    if receipt.operation == "generate":
        return _exam_out(db, exam)
    return _attempt_out(db, exam, db.get(ExamAttempt, receipt.attempt_id))


def _input_error(error):
    if isinstance(error, ExamInputTooLarge):
        raise HTTPException(413, "The selected exam material is too large. Use a smaller saved map.") from None
    raise HTTPException(422, str(error)) from None


def _fail(db, user_id, request_id, token, message):
    db.rollback()
    receipt = _receipt(db, user_id, request_id)
    if receipt is None:
        return
    course_id = receipt.course_id
    with _locked(db, user_id, course_id):
        receipt = _receipt(db, user_id, request_id)
        if receipt and receipt.state == "pending" and receipt.lease_token == token:
            receipt.state, receipt.lease_token, receipt.error = "failed", None, message
            if receipt.attempt_id:
                attempt = db.get(ExamAttempt, receipt.attempt_id)
                if attempt is not None:
                    attempt.state = "failed"
            db.commit()


def _claim(db, user_id, course_id, map_id, request_id, operation, digest, exam_id=None):
    row = ExamRequest(
        user_id=user_id, course_id=course_id, map_id=map_id, exam_id=exam_id,
        request_id=str(request_id), operation=operation, digest=digest, state="pending",
        lease_token=str(uuid4()), lease_until=utcnow() + timedelta(seconds=LEASE_SECONDS),
    )
    db.add(row)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise HTTPException(409, "This request ID is already in use. Check its saved status.") from None
    return row


def _finish_receipt(db, user_id, request_id, token):
    receipt = _receipt(db, user_id, request_id)
    if receipt is None:
        raise HTTPException(404, "Exam request not found.")
    _expire(db, receipt)
    if receipt.state != "pending" or receipt.lease_token != token:
        db.commit()
        raise HTTPException(409, "This request is no longer active. Check its saved status.")
    # Lock the map while checking the evidence and persisting its child result.
    if db.scalar(select(CourseMap.id).where(
        CourseMap.id == receipt.map_id, CourseMap.user_id == user_id,
    ).with_for_update()) is None:
        raise HTTPException(410, "The exam map was deleted.")
    return receipt


@router.post("/maps/{map_id}/exams", status_code=201)
def create_exam(map_id: int, body: CreateIn, request: Request, response: Response,
                user: CurrentUser, db: DbSession, _limit: BodyLimit):
    user_id = user.id
    digest = _digest({"operation": "generate", "map_id": map_id})
    previous = _receipt(db, user_id, body.request_id)
    course_id = previous.course_id if previous else _own_map(db, user_id, map_id).course_id
    with _locked(db, user_id, course_id):
        previous = _receipt(db, user_id, body.request_id)
        if previous:
            return _replay(db, previous, digest, response)
        record = _own_map(db, user_id, map_id)
        inventory = _inventory(record)
        passages = map_passages(db, record)
        try:
            _, selected = prepare_generation(inventory, passages)
        except ExamInputError as error:
            _input_error(error)
        _expire_course(db, user_id, course_id)
        saved = db.scalar(select(func.count()).select_from(Exam).where(Exam.map_id == map_id))
        pending = db.scalar(select(func.count()).select_from(ExamRequest).where(
            ExamRequest.user_id == user_id, ExamRequest.map_id == map_id,
            ExamRequest.operation == "generate", ExamRequest.state == "pending",
        ))
        if saved + pending >= MAX_EXAMS_PER_MAP:
            raise HTTPException(422, "This map has reached its saved exam limit. Reopen an existing exam.")
        spend_model_quota(user_id, COST_EXAM_GENERATION)
        receipt = _claim(db, user_id, course_id, map_id, body.request_id, "generate", digest)
        token = receipt.lease_token
        db.commit()
    try:
        questions = generate_exam(_model(request), inventory, selected, timeout_seconds=30)
        cited = {c["citation"]["passage_id"] for q in questions for c in q["criteria"]}
        evidence = {pid: _digest(selected[pid]) for pid in cited}
        with _locked(db, user_id, course_id):
            receipt = _finish_receipt(db, user_id, body.request_id, token)
            record = _own_map(db, user_id, map_id)
            current = map_passages(db, record)
            # Locks ensure a concurrent deletion either precedes the save or
            # deletes the just-saved citation through its foreign key.
            locked = {p.public_id: p.text for p in db.scalars(select(Passage).where(
                Passage.user_id == user_id, Passage.course_id == course_id,
                Passage.id.in_([int(pid[1:]) for pid in cited]),
            ).with_for_update().execution_options(populate_existing=True))}
            if any(pid not in current or pid not in locked or _digest(locked[pid]) != value
                   for pid, value in evidence.items()):
                raise HTTPException(409, "Exam sources changed. Refresh the map before creating another exam.")
            exam = Exam(user_id=user_id, course_id=course_id, map_id=map_id,
                        version=VERSION, inventory=inventory, evidence=evidence)
            for q in questions:
                criteria = [{k: v for k, v in c.items() if k != "citation"} for c in q["criteria"]]
                exam.questions.append(ExamQuestion(
                    key=q["id"], position=q["position"], prompt=q["prompt"], criteria=criteria,
                    citations=[ExamCitation(
                        criterion_key=c["id"], passage_id=int(c["citation"]["passage_id"][1:]),
                        quote=c["citation"]["quote"],
                    ) for c in q["criteria"]],
                ))
            db.add(exam)
            db.flush()
            receipt.exam_id, receipt.state, receipt.lease_token = exam.id, "completed", None
            db.commit()
            return _exam_out(db, exam)
    except (ModelError, ExamInputError, HTTPException) as error:
        message = "Exam creation is unavailable. Check the saved request before trying again."
        _fail(db, user_id, body.request_id, token,
              error.detail if isinstance(error, HTTPException) and isinstance(error.detail, str)
              else message)
        if isinstance(error, HTTPException):
            raise
        if isinstance(error, ExamInputError):
            _input_error(error)
        raise HTTPException(503 if isinstance(error, ModelUnavailableError) else 502, message) from None


@router.get("/maps/{map_id}/exams")
def list_exams(map_id: int, user: CurrentUser, db: DbSession,
               cursor: int | None = Query(default=None, gt=0), limit: int = Query(default=20, ge=1, le=50)):
    _own_map(db, user.id, map_id)
    query = select(Exam).where(Exam.user_id == user.id, Exam.map_id == map_id)
    if cursor:
        query = query.where(Exam.id < cursor)
    rows = list(db.scalars(query.order_by(Exam.id.desc()).limit(limit + 1)))
    items = [{"id": e.id, "map_id": e.map_id, "course_id": e.course_id, "created_at": e.created_at,
              "attempt_count": db.scalar(select(func.count()).select_from(ExamAttempt).where(
                  ExamAttempt.exam_id == e.id, ExamAttempt.state == "completed"))} for e in rows[:limit]]
    return {"items": items, "next_cursor": rows[limit - 1].id if len(rows) > limit else None}


@router.get("/exams/{exam_id}")
def get_exam(exam_id: int, user: CurrentUser, db: DbSession):
    return _exam_out(db, _own_exam(db, user.id, exam_id))


@router.post("/exams/{exam_id}/attempts", status_code=201)
def submit_attempt(exam_id: int, body: AttemptIn, request: Request, response: Response,
                   user: CurrentUser, db: DbSession, _limit: BodyLimit):
    user_id = user.id
    answers = sorted([a.model_dump() for a in body.answers], key=lambda a: a["question_id"])
    digest = _digest({"operation": "grade", "exam_id": exam_id, "answers": answers})
    previous = _receipt(db, user_id, body.request_id)
    course_id = previous.course_id if previous else _own_exam(db, user_id, exam_id).course_id
    with _locked(db, user_id, course_id):
        previous = _receipt(db, user_id, body.request_id)
        if previous:
            return _replay(db, previous, digest, response)
        exam = _own_exam(db, user_id, exam_id, lock=True)
        live = _evidence(db, exam, lock=True)
        if len(live) != len(exam.evidence):
            raise HTTPException(409, "The sources for these questions changed. Create a new exam from available material.")
        questions, inventory = _questions(exam), copy.deepcopy(exam.inventory)
        passages = {pid: p.text for pid, p in live.items()}
        try:
            prepare_grading(questions, inventory, passages, answers)
        except ExamInputError as error:
            _input_error(error)
        _expire_course(db, user_id, course_id)
        count = db.scalar(select(func.count()).select_from(ExamAttempt).where(
            ExamAttempt.exam_id == exam_id, ExamAttempt.state.in_(("pending", "completed")),
        ))
        if count >= MAX_ATTEMPTS_PER_EXAM:
            raise HTTPException(422, "This exam has reached its attempt limit. Reopen a result or create another exam.")
        # Refused quota requests cannot persist arbitrarily many private answer
        # batches by changing UUIDs. Accepted attempts reserve quota first.
        spend_model_quota(user_id, COST_EXAM_GRADING)
        receipt = _claim(db, user_id, course_id, exam.map_id, body.request_id, "grade", digest, exam_id)
        attempt = ExamAttempt(user_id=user_id, exam_id=exam_id, state="pending", answers=answers,
                              grading_complete=False, version=VERSION)
        db.add(attempt)
        db.flush()
        receipt.attempt_id = attempt.id
        token, attempt_id = receipt.lease_token, attempt.id
        db.commit()
    try:
        result = grade_exam(_model(request), questions, inventory, passages, answers, timeout_seconds=30)
        with _locked(db, user_id, course_id):
            receipt = _finish_receipt(db, user_id, body.request_id, token)
            exam = _own_exam(db, user_id, exam_id, lock=True)
            if len(_evidence(db, exam, lock=True)) != len(exam.evidence):
                raise HTTPException(409, "Exam sources changed during grading. Your answers are saved; no grade was published.")
            attempt = db.get(ExamAttempt, attempt_id)
            attempt.grading_complete = result.pop("grading_complete")
            attempt.results, attempt.state, attempt.completed_at = result, "completed", utcnow()
            receipt.state, receipt.lease_token = "completed", None
            db.commit()
            return _attempt_out(db, exam, attempt)
    except (ModelError, ExamInputError, HTTPException) as error:
        message = GRADING_UNAVAILABLE
        _fail(db, user_id, body.request_id, token,
              error.detail if isinstance(error, HTTPException) and isinstance(error.detail, str)
              else message)
        if isinstance(error, HTTPException):
            raise
        if isinstance(error, ExamInputError):
            _input_error(error)
        raise HTTPException(503 if isinstance(error, ModelUnavailableError) else 502, message) from None


@router.get("/exams/{exam_id}/attempts")
def list_attempts(exam_id: int, user: CurrentUser, db: DbSession,
                  cursor: int | None = Query(default=None, gt=0), limit: int = Query(default=20, ge=1, le=50)):
    _own_exam(db, user.id, exam_id)
    query = select(ExamAttempt).where(ExamAttempt.exam_id == exam_id, ExamAttempt.user_id == user.id)
    if cursor:
        query = query.where(ExamAttempt.id < cursor)
    rows = list(db.scalars(query.order_by(ExamAttempt.id.desc()).limit(limit + 1)))
    return {"items": [{key: getattr(a, key) for key in (
        "id", "exam_id", "state", "created_at", "grading_complete",
    )} for a in rows[:limit]], "next_cursor": rows[limit - 1].id if len(rows) > limit else None}


@router.get("/exam-attempts/{attempt_id}")
def get_attempt(attempt_id: int, user: CurrentUser, db: DbSession):
    attempt = db.scalar(select(ExamAttempt).where(
        ExamAttempt.id == attempt_id, ExamAttempt.user_id == user.id,
    ))
    if attempt is None:
        raise HTTPException(404, "Exam attempt not found.")
    user_id, exam_id = user.id, attempt.exam_id
    exam = _own_exam(db, user_id, exam_id)
    if attempt.state == "pending":
        with _locked(db, user_id, exam.course_id):
            receipt = db.scalar(select(ExamRequest).where(
                ExamRequest.user_id == user_id, ExamRequest.attempt_id == attempt_id,
            ))
            if receipt:
                _expire(db, receipt)
                db.commit()
            exam = _own_exam(db, user_id, exam_id)
            attempt = db.get(ExamAttempt, attempt_id)
            return _attempt_out(db, exam, attempt)
    return _attempt_out(db, exam, attempt)


@router.get("/exam-requests/{request_id}")
def get_request(request_id: UUID, user: CurrentUser, db: DbSession):
    receipt = _receipt(db, user.id, request_id)
    if receipt is None:
        raise HTTPException(404, "Exam request not found.")
    user_id, course_id = user.id, receipt.course_id
    with _locked(db, user_id, course_id):
        receipt = _receipt(db, user_id, request_id)
        _expire(db, receipt)
        db.commit()
        return _receipt_out(db, receipt)


@router.post("/exam-requests/{request_id}/cancel")
def cancel_request(request_id: UUID, body: CancelIn, user: CurrentUser,
                   db: DbSession, _limit: BodyLimit):
    user_id = user.id
    with _locked(db, user_id, body.course_id, lock_owner=True):
        receipt = _receipt(db, user_id, request_id)
        if receipt:
            if (receipt.course_id != body.course_id or receipt.map_id != body.map_id
                    or receipt.operation != body.operation
                    or (body.operation == "grade" and receipt.exam_id != body.exam_id)):
                raise HTTPException(404, "Exam request not found.")
            _expire(db, receipt)
            if receipt.state == "pending":
                receipt.state, receipt.lease_token = "cancelled", None
                receipt.error = "This exam request was cancelled."
                if receipt.attempt_id:
                    attempt = db.get(ExamAttempt, receipt.attempt_id)
                    if attempt is not None:
                        attempt.state = "cancelled"
        else:
            record = _own_map(db, user_id, body.map_id)
            if record.course_id != body.course_id:
                raise HTTPException(404, "Map not found.")
            if body.operation == "grade":
                exam = _own_exam(db, user_id, body.exam_id)
                if exam.map_id != body.map_id:
                    raise HTTPException(404, "Exam not found.")
            elif body.exam_id is not None:
                raise HTTPException(422, "An exam creation request cannot name an exam.")
            _bound_cancellation_creation(db, user_id)
            receipt = ExamRequest(
                user_id=user_id, course_id=body.course_id, map_id=body.map_id,
                exam_id=body.exam_id, request_id=str(request_id), operation=body.operation,
                state="cancelled", error="This exam request was cancelled.",
            )
            db.add(receipt)
            try:
                db.flush()
            except IntegrityError:
                db.rollback()
                raise HTTPException(409, "This request ID is already in use. Check its saved status.") from None
        db.commit()
        return _receipt_out(db, receipt)
