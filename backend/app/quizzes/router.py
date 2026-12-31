"""Fix quizzes: a short quiz on one node of a map, graded on the server.

POST /api/maps/{map_id}/nodes/{node_key}/quiz writes a quiz on that node and
its neighbours, from the passages they cite. The reply has the questions and
choices but never the answers. POST /api/quizzes/{id}/attempts grades the
student's picks and only then shows the answers, explanations and sources.

Every query is scoped to the signed-in user (threat model T6). The model
sees only passages that this student's map cites (T1, T4), and edited node
text goes into the prompt as data (T3). Logs hold counts only (T14).
"""

from __future__ import annotations

import logging
from datetime import datetime

from fastapi import APIRouter, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import func, select

from app.ai import ConceptMap, Edge, ModelError, ModelUnavailableError, Node
from app.ai.quiz import generate_quiz
from app.auth.deps import CurrentUser, DbSession
from app.auth.ratelimit import COST_QUIZ, model_quota, spend_model_quota
from app.maps.router import ModelClientDep, _own_map
from app.models import (
    CourseMap,
    Explanation,
    ExplanationFlag,
    FixQuiz,
    FixQuizQuestion,
    MapNode,
    Passage,
    QuizAttempt,
)

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["quizzes"])

# Each quiz is a model call. Calls spend from the per-user model budget
# (threat model T11); this also caps how many quizzes one node can collect.
MAX_QUIZZES_PER_NODE = 10


# --- Schemas ---------------------------------------------------------------


class CreateQuizIn(BaseModel):
    # The Compare finding that opened Fix. A red one makes question 1 test
    # the student's own mistake; omitted, the quiz covers the concept.
    flag_id: int | None = None


class QuestionOut(BaseModel):
    position: int  # 0-based; answers are sent in this order
    node_id: str  # the node it tests, "n3"
    question: str
    choices: list[str]


class QuizOut(BaseModel):
    id: int
    map_id: int
    node_id: str  # the node the quiz is about
    created_at: datetime
    removed_count: int  # questions the validator removed
    questions: list[QuestionOut]


class AttemptIn(BaseModel):
    answers: list[int] = Field(max_length=10, description="Chosen index for each question.")


class SourceOut(BaseModel):
    passage_id: str | None  # None if the file was deleted after the quiz was written
    location: str | None
    quote: str


class ResultOut(BaseModel):
    position: int
    chosen: int
    correct: bool
    answer_index: int
    explanation: str
    source: SourceOut


class AttemptOut(BaseModel):
    id: int
    score: int
    total: int
    passed: bool  # every answer right
    results: list[ResultOut]


# --- Helpers -----------------------------------------------------------------


def _own_quiz(db: DbSession, user_id: int, quiz_id: int) -> FixQuiz:
    quiz = db.scalar(select(FixQuiz).where(FixQuiz.id == quiz_id, FixQuiz.user_id == user_id))
    if quiz is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Quiz not found.")
    return quiz


def _node_by_key(record: CourseMap, key: str) -> MapNode:
    for node in record.nodes:
        if node.key == key:
            return node
    raise HTTPException(status.HTTP_404_NOT_FOUND, "Node not found.")


def _misconception(
    db: DbSession, user_id: int, record: CourseMap, focus: MapNode, flag_id: int | None
) -> str | None:
    """The student's wrong sentence from a red flag on this concept, or None.

    The flag must be the student's own, from an explanation of this map, on
    this concept (else 404, like any other student's data). A gray or green
    flag, a disputed one, or one without the student's words, gives a general
    quiz.
    """
    if flag_id is None:
        return None
    flag = db.scalar(
        select(ExplanationFlag)
        .join(Explanation, ExplanationFlag.explanation_id == Explanation.id)
        .where(
            ExplanationFlag.id == flag_id,
            ExplanationFlag.node_id == focus.id,
            Explanation.user_id == user_id,
            Explanation.map_id == record.id,
        )
    )
    if flag is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Finding not found.")
    if (flag.status != "incorrect" or flag.disputed_at is not None
            or not (flag.student_quote or "").strip()):
        return None
    return flag.student_quote


def _branch(record: CourseMap, focus: MapNode) -> tuple[ConceptMap, set[int]]:
    """The focus node, its neighbours and the edges between them, as the AI
    layer's ConceptMap, plus the passage ids they cite."""
    nodes = {focus.id: focus}
    edges = []
    for edge in record.edges:
        if focus.id in (edge.source_id, edge.target_id):
            other = edge.target if edge.source_id == focus.id else edge.source
            nodes[other.id] = other
            edges.append(edge)
    passage_ids = {c.passage_id for e in edges for c in e.citations}
    passage_ids.update(c.passage_id for n in nodes.values() for c in n.citations)
    branch = ConceptMap(
        nodes=[Node(id=n.key, label=n.label, summary=n.summary, confidence=n.confidence)
               for n in nodes.values()],
        edges=[Edge(source=e.source.key, target=e.target.key, relation=e.relation,
                    confidence=e.confidence)
               for e in edges],
    )
    return branch, passage_ids


def _quiz_out(quiz: FixQuiz) -> QuizOut:
    return QuizOut(
        id=quiz.id, map_id=quiz.map_id, node_id=quiz.node.key, created_at=quiz.created_at,
        removed_count=quiz.removed_count,
        questions=[
            QuestionOut(position=q.position, node_id=q.node_key, question=q.question,
                        choices=q.choices)
            for q in quiz.questions
        ],
    )


# --- Endpoints ---------------------------------------------------------------


@router.post(
    "/maps/{map_id}/nodes/{node_key}/quiz",
    response_model=QuizOut,
    status_code=status.HTTP_201_CREATED,
)
def create_quiz(
    map_id: int, node_key: str, user: CurrentUser, db: DbSession, client: ModelClientDep,
    body: CreateQuizIn | None = None,
) -> QuizOut:
    """Write a new quiz on one node of the student's map and save it."""
    record = _own_map(db, user.id, map_id)
    focus = _node_by_key(record, node_key)
    misconception = _misconception(db, user.id, record, focus, body.flag_id if body else None)
    count = db.scalar(
        select(func.count()).select_from(FixQuiz)
        .where(FixQuiz.node_id == focus.id, FixQuiz.user_id == user.id)
    )
    if count >= MAX_QUIZZES_PER_NODE:
        raise HTTPException(422, "This concept has reached the limit on quizzes. "
                                 "Retake one of its earlier quizzes instead.")

    branch, passage_ids = _branch(record, focus)
    rows = db.scalars(
        select(Passage).where(Passage.id.in_(passage_ids), Passage.user_id == user.id)
    )
    passages = {p.public_id: p.text for p in rows}
    if not passages:
        raise HTTPException(422, "The files behind this concept were deleted. "
                                 "Rebuild the map, then try the quiz again.")

    spend_model_quota(user.id, COST_QUIZ)  # T11: before the call, so failures count too
    try:
        result = generate_quiz(
            client, branch, passages, focus=focus.key, misconception=misconception
        )
    except ValueError:
        # The only ValueError left here is input over the quiz size cap.
        model_quota.refund(user.id, COST_QUIZ)  # refused before any model call
        raise HTTPException(
            413, "The materials behind this concept are too long for a quiz.",
        ) from None
    except ModelUnavailableError:
        raise HTTPException(
            503, "The AI service is slow or unavailable right now. Try again in a minute.",
        ) from None
    except ModelError:
        raise HTTPException(
            502, "The AI returned a quiz we could not use. Try again.",
        ) from None

    questions = result.quiz.questions
    log.info(
        "quiz written: map=%d node=%s branch=%d passages=%d questions=%d removed=%d",
        record.id, focus.key, len(branch.nodes), len(passages), len(questions), len(result.issues),
    )
    if not questions:
        raise HTTPException(
            502, "We could not write quiz questions backed by your materials. Try again.",
        )

    quiz = FixQuiz(
        user_id=user.id, map_id=record.id, node_id=focus.id, removed_count=len(result.issues),
        questions=[
            # The validator only keeps citations of passages in the scoped
            # mapping, whose keys are "p<id>", so the int() cannot fail.
            FixQuizQuestion(
                position=i, node_key=q.node_id, question=q.question, choices=q.choices,
                answer_index=q.answer_index, explanation=q.explanation,
                passage_id=int(q.citation.passage_id[1:]), quote=q.citation.quote,
            )
            for i, q in enumerate(questions)
        ],
    )
    record.quizzes.append(quiz)
    db.commit()
    db.refresh(quiz)
    return _quiz_out(quiz)


@router.get("/quizzes/{quiz_id}", response_model=QuizOut)
def get_quiz(quiz_id: int, user: CurrentUser, db: DbSession) -> QuizOut:
    """A saved quiz, to retake it. Still without answers."""
    return _quiz_out(_own_quiz(db, user.id, quiz_id))


@router.post(
    "/quizzes/{quiz_id}/attempts", response_model=AttemptOut, status_code=status.HTTP_201_CREATED
)
def submit_attempt(
    quiz_id: int, body: AttemptIn, user: CurrentUser, db: DbSession
) -> AttemptOut:
    """Grade one answer per question, save the attempt, and show the answers."""
    quiz = _own_quiz(db, user.id, quiz_id)
    questions = quiz.questions
    if len(body.answers) != len(questions):
        raise HTTPException(422, f"Send one answer for each of the {len(questions)} questions.")
    if any(not 0 <= a < len(q.choices) for a, q in zip(body.answers, questions, strict=True)):
        raise HTTPException(422, "An answer does not match any of its question's choices.")

    results = [
        ResultOut(
            position=q.position, chosen=a, correct=a == q.answer_index,
            answer_index=q.answer_index, explanation=q.explanation,
            source=SourceOut(
                passage_id=q.passage.public_id if q.passage else None,
                location=q.passage.location if q.passage else None,
                quote=q.quote,
            ),
        )
        for a, q in zip(body.answers, questions, strict=True)
    ]
    score = sum(r.correct for r in results)
    attempt = QuizAttempt(
        user_id=user.id, answers=body.answers, score=score, total=len(questions)
    )
    quiz.attempts.append(attempt)
    db.commit()
    return AttemptOut(
        id=attempt.id, score=score, total=len(questions), passed=score == len(questions),
        results=results,
    )
