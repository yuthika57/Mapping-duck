"""Explain and compare: a student explains a topic of their map, and the duck
flags each concept green, red, gray or "not covered", citing their materials.

Every query is scoped to the signed-in user (threat model T6): another
user's map or explanation answers 404. The model sees only this student's
passages, the chosen part of their map and their explanation, each as
delimited data (T2, T3), and validate_compare checks every flag before it is
saved (T1, T12). Model failures become a clear message, never a crash. Logs
hold counts only, never student text (T14).
"""

from __future__ import annotations

import logging
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import select

from app.ai import (
    ConceptMap,
    FlagStatus,
    ModelError,
    ModelUnavailableError,
)
from app.ai.compare import (
    MAX_EXPLANATION_CHARS,
    MAX_FOLLOW_UP_ANSWER_CHARS,
    MAX_FOLLOW_UP_QUESTION_CHARS,
    CompareOutcome,
    FollowUpAnswer,
    compare_explanation,
)
from app.ai.embeddings import EmbeddingClient, get_embedding_client
from app.ai.follow_up import ask_follow_up
from app.auth.deps import CurrentUser, DbSession
from app.auth.ratelimit import (
    COST_COMPARE,
    LoginRateLimiter,
    model_quota,
    spend_model_quota,
)
from app.maps.router import ModelClientDep, _own_map, map_passages
from app.models import CourseMap, Explanation, ExplanationFlag, MapCitation
from app.search import retrieve_passages

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["explain"])

MAX_TOPIC_NODES = 30
# Passages ranked against the explanation (RAG). They go into the prompt
# right after the topic's own cited passages.
RETRIEVE_K = 8
# Per-user limit on compare calls (threat model T11, cost abuse). The
# sign-in limiter counts events in a sliding window, which is what we need.
COMPARES_PER_WINDOW = 20
WINDOW_SECONDS = 10 * 60
compare_limiter = LoginRateLimiter(max_failures=COMPARES_PER_WINDOW, window=WINDOW_SECONDS)

Embedder = Annotated[EmbeddingClient, Depends(get_embedding_client)]


# --- Schemas ---------------------------------------------------------------


class FollowUpIn(BaseModel):
    """The duck's question (as the follow-up endpoint returned it) and the
    student's answer. Both are untrusted text, like the explanation."""

    question: str = Field(min_length=1, max_length=MAX_FOLLOW_UP_QUESTION_CHARS)
    answer: str = Field(max_length=MAX_FOLLOW_UP_ANSWER_CHARS + 200)


class ExplanationIn(BaseModel):
    topic: list[str] = Field(
        min_length=1, max_length=MAX_TOPIC_NODES,
        description='Node ids of the chosen topic, e.g. ["n7", "n8", "n9"].',
    )
    # A little over the AI layer's limit, so its friendly message is the one
    # the student sees, not a schema error.
    text: str = Field(max_length=MAX_EXPLANATION_CHARS + 500)
    # Only on POST .../explanations, when the student answered the duck.
    follow_up: FollowUpIn | None = None


class FollowUpOut(BaseModel):
    question: str | None  # None: no question needed (or the duck could not ask)
    node_id: str | None  # the concept it is about, e.g. "n8"
    label: str | None


class FollowUpPairOut(BaseModel):
    question: str
    answer: str


class FlagCitationOut(BaseModel):
    passage_id: str  # "p42", for GET /api/passages/{id}
    location: str
    quote: str


class FlagOut(BaseModel):
    id: int
    node_id: str  # "n8"
    label: str
    status: FlagStatus
    reason: str
    citation: FlagCitationOut | None
    student_quote: str | None  # the student's own words (always set on red flags)
    confidence: float
    disputed: bool


class ExplanationSummaryOut(BaseModel):
    id: int
    map_id: int
    course_id: int
    topic: list[str]
    created_at: datetime
    counts: dict[str, int]  # undisputed flags per status, plus "disputed" and "unjudged"


class ExplanationOut(ExplanationSummaryOut):
    text: str
    follow_up: FollowUpPairOut | None  # the duck's question and the answer
    flags: list[FlagOut]
    unjudged: list[str]  # topic nodes with no flag: show neutral
    changed_count: int  # flags the validator removed or downgraded


# --- Helpers -----------------------------------------------------------------


def _own_explanation(db: DbSession, user_id: int, explanation_id: int) -> Explanation:
    record = db.scalar(
        select(Explanation).where(
            Explanation.id == explanation_id, Explanation.user_id == user_id
        )
    )
    if record is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Explanation not found.")
    return record


def _live(citations: list[MapCitation]) -> list[dict]:
    # A citation's passage is gone if its file was deleted; skip it.
    return [
        {"passage_id": c.passage.public_id, "quote": c.quote}
        for c in citations
        if c.passage is not None
    ]


def stored_concept_map(record: CourseMap) -> ConceptMap:
    """A saved map in the AI layer's ConceptMap shape (node ids are keys)."""
    return ConceptMap.model_validate({
        "nodes": [
            {"id": n.key, "label": n.label, "summary": n.summary,
             "citations": _live(n.citations), "confidence": n.confidence}
            for n in record.nodes
        ],
        "edges": [
            {"source": e.source.key, "target": e.target.key, "relation": e.relation,
             "citations": _live(e.citations), "confidence": e.confidence}
            for e in record.edges
        ],
    })


def _counts(record: Explanation) -> dict[str, int]:
    counts = {s.value: 0 for s in FlagStatus}
    counts["disputed"] = 0
    for flag in record.flags:
        bucket = "disputed" if flag.disputed_at is not None else flag.status
        counts[bucket] = counts.get(bucket, 0) + 1
    counts["unjudged"] = len(record.unjudged or [])
    return counts


def _summary_out(record: Explanation) -> ExplanationSummaryOut:
    return ExplanationSummaryOut(
        id=record.id, map_id=record.map_id, course_id=record.course_id,
        topic=list(record.topic), created_at=record.created_at, counts=_counts(record),
    )


def _flag_out(flag: ExplanationFlag) -> FlagOut:
    citation = None
    if flag.passage is not None and flag.quote:
        citation = FlagCitationOut(
            passage_id=flag.passage.public_id, location=flag.passage.location, quote=flag.quote
        )
    return FlagOut(
        id=flag.id, node_id=flag.node.key, label=flag.node.label,
        status=FlagStatus(flag.status), reason=flag.reason, citation=citation,
        student_quote=flag.student_quote, confidence=flag.confidence,
        disputed=flag.disputed_at is not None,
    )


def _explanation_out(record: Explanation) -> ExplanationOut:
    return ExplanationOut(
        **_summary_out(record).model_dump(),
        text=record.text,
        follow_up=(
            FollowUpPairOut(question=record.follow_up_question, answer=record.follow_up_answer)
            if record.follow_up_question and record.follow_up_answer
            else None
        ),
        flags=[_flag_out(f) for f in record.flags],
        unjudged=list(record.unjudged or []),
        changed_count=record.changed_count,
    )


def _rank_passages(
    db: DbSession, embedder: EmbeddingClient, user_id: int, course_id: int,
    passages: dict[str, str], text: str,
) -> dict[str, str]:
    """The same passages, reordered so the ones most relevant to the
    explanation come first after the topic's cited ones (RAG). Retrieval is
    a help, not a requirement: on any failure, keep document order."""
    try:
        ranked = retrieve_passages(db, embedder, user_id, course_id, text[:500], k=RETRIEVE_K)
    except Exception:
        log.warning("retrieval failed for compare; using document order", exc_info=True)
        return passages
    first = {pid: passages[pid] for pid in ranked if pid in passages}
    return {**first, **{pid: t for pid, t in passages.items() if pid not in first}}


def stored_follow_up(record: Explanation) -> FollowUpAnswer | None:
    """The follow-up saved with an explanation, ready to compare again."""
    if record.follow_up_question and record.follow_up_answer:
        return FollowUpAnswer(record.follow_up_question, record.follow_up_answer)
    return None


def save_explanation(
    db: DbSession, user_id: int, record: CourseMap, topic: list[str], text: str,
    outcome: CompareOutcome, follow_up: FollowUpAnswer | None = None,
) -> Explanation:
    """Save a validated compare outcome as an explanation with its flags."""
    nodes = {n.key: n for n in record.nodes}
    explanation = Explanation(
        user_id=user_id, course_id=record.course_id, map_id=record.id, topic=topic,
        text=text.strip(), unjudged=outcome.unjudged, changed_count=len(outcome.issues),
        follow_up_question=follow_up.question.strip() if follow_up else None,
        follow_up_answer=follow_up.answer.strip() if follow_up else None,
    )
    for flag in outcome.result.flags:
        citation = flag.citation
        explanation.flags.append(ExplanationFlag(
            node=nodes[flag.node_id], status=flag.status.value, reason=flag.reason,
            # Validated citations name passages in `passages`: "p<id>".
            passage_id=int(citation.passage_id[1:]) if citation else None,
            quote=citation.quote if citation else None,
            student_quote=flag.student_quote, confidence=flag.confidence,
        ))
    db.add(explanation)
    db.commit()
    db.refresh(explanation)
    return explanation


# --- Endpoints ---------------------------------------------------------------


@router.post(
    "/maps/{map_id}/explanations",
    response_model=ExplanationOut,
    status_code=status.HTTP_201_CREATED,
)
def create_explanation(
    map_id: int,
    body: ExplanationIn,
    user: CurrentUser,
    db: DbSession,
    client: ModelClientDep,
    embedder: Embedder,
) -> ExplanationOut:
    """Compare the student's explanation of a topic with their map and save
    the validated flags."""
    record = _own_map(db, user.id, map_id)
    keys = {n.key for n in record.nodes}
    topic = list(dict.fromkeys(k for k in body.topic if k in keys))  # keep order, drop dupes
    if not topic:
        raise HTTPException(422, "Choose at least one concept from this map to explain.")
    passages = map_passages(db, record)  # only the files the map was built from
    if not passages:
        raise HTTPException(
            422, "The files this map was built from are gone. Upload them again and rebuild."
        )

    limit_key = f"user:{user.id}"
    if compare_limiter.blocked(limit_key):
        raise HTTPException(
            429, "You have checked a lot of explanations in a short time. "
                 "Take a break and try again in a few minutes.",
        )
    spend_model_quota(user.id, COST_COMPARE)  # T11: shared with the other model endpoints

    follow_up = None
    if body.follow_up and body.follow_up.answer.strip():
        follow_up = FollowUpAnswer(body.follow_up.question, body.follow_up.answer)
    passages = _rank_passages(db, embedder, user.id, record.course_id, passages, body.text)
    try:
        outcome = compare_explanation(
            client, passages=passages, concept_map=stored_concept_map(record),
            explanation=body.text, topic_node_ids=topic, follow_up=follow_up,
        )
    except ValueError as err:
        # Raised before any model call; compare_explanation's messages are
        # written for the student. Not counted against the limit.
        model_quota.refund(user.id, COST_COMPARE)
        raise HTTPException(422, str(err)) from None
    except ModelUnavailableError:
        compare_limiter.record_failure(limit_key)
        raise HTTPException(
            503, "The duck could not reach the AI right now. Your text is still here: "
                 "try Compare again in a minute.",
        ) from None
    except ModelError:
        compare_limiter.record_failure(limit_key)
        raise HTTPException(
            502, "The AI gave an answer we could not check. Your text is still here: "
                 "try Compare again.",
        ) from None
    compare_limiter.record_failure(limit_key)  # "failure" = one model call here

    explanation = save_explanation(
        db, user.id, record, topic, body.text, outcome, follow_up
    )
    counts = _counts(explanation)
    log.info(
        "compare done: map=%d topic=%d correct=%d incorrect=%d missing=%d "
        "not_covered=%d unjudged=%d changed=%d",
        record.id, len(topic), counts["correct"], counts["incorrect"], counts["missing"],
        counts["not_covered"], counts["unjudged"], explanation.changed_count,
    )
    return _explanation_out(explanation)


@router.post("/maps/{map_id}/follow-up", response_model=FollowUpOut)
def create_follow_up(
    map_id: int,
    body: ExplanationIn,
    user: CurrentUser,
    db: DbSession,
    client: ModelClientDep,
    embedder: Embedder,
) -> FollowUpOut:
    """Before comparing, ask whether the duck needs one clarifying question.

    Nothing is saved. The question is a help, never a gate: when the model is
    slow, unavailable or proposes a question that fails the checks, this
    answers "no question" and the student goes straight to compare.
    """
    record = _own_map(db, user.id, map_id)
    keys = {n.key for n in record.nodes}
    topic = list(dict.fromkeys(k for k in body.topic if k in keys))
    if not topic:
        raise HTTPException(422, "Choose at least one concept from this map to explain.")
    passages = map_passages(db, record)  # only the files the map was built from
    if not passages:
        raise HTTPException(
            422, "The files this map was built from are gone. Upload them again and rebuild."
        )
    no_question = FollowUpOut(question=None, node_id=None, label=None)

    limit_key = f"user:{user.id}"
    if compare_limiter.blocked(limit_key):
        return no_question  # save the student's budget for the compare itself
    spend_model_quota(user.id, COST_COMPARE)

    passages = _rank_passages(db, embedder, user.id, record.course_id, passages, body.text)
    try:
        outcome = ask_follow_up(
            client, passages=passages, concept_map=stored_concept_map(record),
            explanation=body.text, topic_node_ids=topic,
        )
    except ValueError as err:
        model_quota.refund(user.id, COST_COMPARE)
        raise HTTPException(422, str(err)) from None
    except ModelError:
        compare_limiter.record_failure(limit_key)
        log.warning("follow-up skipped: model failed (map=%d)", record.id)
        return no_question
    compare_limiter.record_failure(limit_key)

    log.info(
        "follow-up: map=%d topic=%d asked=%s dropped=%d",
        record.id, len(topic), outcome.question is not None, len(outcome.issues),
    )
    if outcome.question is None:
        return no_question
    label = next(n.label for n in record.nodes if n.key == outcome.node_id)
    return FollowUpOut(question=outcome.question, node_id=outcome.node_id, label=label)


@router.get("/maps/{map_id}/explanations", response_model=list[ExplanationSummaryOut])
def list_explanations(map_id: int, user: CurrentUser, db: DbSession) -> list[ExplanationSummaryOut]:
    """This map's explanations, newest first."""
    record = _own_map(db, user.id, map_id)
    rows = db.scalars(
        select(Explanation)
        .where(Explanation.map_id == record.id, Explanation.user_id == user.id)
        .order_by(Explanation.id.desc())
    )
    return [_summary_out(r) for r in rows]


@router.get("/explanations/{explanation_id}", response_model=ExplanationOut)
def get_explanation(explanation_id: int, user: CurrentUser, db: DbSession) -> ExplanationOut:
    return _explanation_out(_own_explanation(db, user.id, explanation_id))
