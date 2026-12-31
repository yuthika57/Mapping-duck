"""GET /api/courses/{course_id}/notebook: the duck's notebook (screen 6), and
GET /api/courses/{course_id}/review: its weak-topic review queue.

Open red and gray concepts, weakest first, each with the passage that shows
the right idea and the student's own words, plus the concepts fixed since.
Another student's course answers 404 (threat model T6).
"""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from fastapi import APIRouter
from pydantic import BaseModel

from app.auth.deps import CurrentUser, DbSession
from app.notebook.review import build_review
from app.notebook.service import Entry, build_notebook
from app.uploads.router import _own_course

router = APIRouter(prefix="/api", tags=["notebook"])


class NotebookCitationOut(BaseModel):
    passage_id: str  # "p42", for GET /api/passages/{id}
    location: str
    quote: str


class OpenItemOut(BaseModel):
    map_id: int  # where to start a fix quiz:
    node_id: str  # POST /api/maps/{map_id}/nodes/{node_id}/quiz
    label: str
    color: Literal["red", "gray"]
    reason: str  # why the duck flagged it, from the latest red or gray flag
    citation: NotebookCitationOut | None  # None if its file was deleted
    student_quote: str | None  # the student's own words (red flags)
    explanation_id: int  # the explanation that flagged it last
    opened_at: datetime
    times_red: int
    times_gray: int
    quiz_misses: int


class FixedItemOut(BaseModel):
    map_id: int
    node_id: str
    label: str
    fixed_at: datetime


class NotebookOut(BaseModel):
    course_id: int
    open_count: int
    fixed_count: int
    concept_count: int  # concepts on the newest map (0 with no map)
    correct_count: int  # of those, right in the latest flag or quiz answer
    open: list[OpenItemOut]  # weakest first
    fixed: list[FixedItemOut]  # most recently fixed first


def _open_out(entry: Entry) -> OpenItemOut:
    flag = entry.flag
    citation = None
    if flag.passage is not None:
        citation = NotebookCitationOut(
            passage_id=flag.passage.public_id, location=flag.passage.location,
            quote=flag.quote or "",
        )
    return OpenItemOut(
        map_id=entry.node.map_id, node_id=entry.node.key, label=entry.label,
        color=entry.color, reason=flag.reason, citation=citation,
        student_quote=flag.student_quote, explanation_id=flag.explanation_id,
        opened_at=entry.opened_at, times_red=entry.red_count,
        times_gray=entry.gray_count, quiz_misses=entry.quiz_misses,
    )


@router.get("/courses/{course_id}/notebook", response_model=NotebookOut)
def get_notebook(course_id: int, user: CurrentUser, db: DbSession) -> NotebookOut:
    _own_course(db, user.id, course_id)
    notebook = build_notebook(db, user.id, course_id)
    return NotebookOut(
        course_id=course_id,
        open_count=len(notebook.open_items),
        fixed_count=len(notebook.fixed_items),
        concept_count=notebook.concept_count,
        correct_count=notebook.correct_count,
        open=[_open_out(e) for e in notebook.open_items],
        fixed=[
            FixedItemOut(map_id=e.node.map_id, node_id=e.node.key, label=e.label,
                         fixed_at=e.fixed_at)
            for e in notebook.fixed_items
        ],
    )


class ReviewItemOut(BaseModel):
    map_id: int  # always the course's newest map
    node_id: str
    label: str
    color: Literal["red", "gray"]
    quiz_id: int | None  # retake GET /api/quizzes/{quiz_id}; None: write a new quiz
    times_red: int
    times_gray: int
    quiz_misses: int


class ReviewOut(BaseModel):
    course_id: int
    open_count: int  # every open concept in the notebook
    skipped_count: int  # open concepts not on the newest map: rebuild the map first
    items: list[ReviewItemOut]  # weakest first


@router.get("/courses/{course_id}/review", response_model=ReviewOut)
def get_review(course_id: int, user: CurrentUser, db: DbSession) -> ReviewOut:
    """Weak-topic review: the open concepts to quiz on, weakest first. Makes
    no model call; writing a missing quiz is the client's next step."""
    _own_course(db, user.id, course_id)
    review = build_review(db, user.id, course_id)
    return ReviewOut(
        course_id=course_id,
        open_count=review.open_count,
        skipped_count=review.skipped_count,
        items=[
            ReviewItemOut(
                map_id=i.entry.node.map_id, node_id=i.entry.node.key, label=i.entry.label,
                color=i.entry.color, quiz_id=i.quiz_id, times_red=i.entry.red_count,
                times_gray=i.entry.gray_count, quiz_misses=i.entry.quiz_misses,
            )
            for i in review.items
        ],
    )
