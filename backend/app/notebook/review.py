"""Weak-topic review: the notebook's open concepts as a quiz queue.

The queue is the notebook's open list (weakest first), cut to the concepts
on the course's newest map, since a fix quiz is written from that map. For
each one it offers a saved quiz to retake when there is one the student has
not passed yet: a retake costs no model call (threat model T11). Otherwise
the client writes a new quiz with POST /api/maps/{map_id}/nodes/{key}/quiz.

Nothing is saved here. Passing a quiz fixes the concept in the notebook, so
it leaves the queue on the next request.
"""

from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import FixQuiz, QuizAttempt
from app.notebook.service import Entry, build_notebook

MAX_REVIEW_ITEMS = 10


@dataclass
class ReviewItem:
    entry: Entry
    quiz_id: int | None  # a saved quiz to retake, or None: write a new one


@dataclass
class Review:
    items: list[ReviewItem]  # weakest first, at most MAX_REVIEW_ITEMS
    open_count: int  # every open concept in the notebook
    skipped_count: int  # open concepts not on the newest map (rebuild first)


def _quiz_to_retake(db: Session, user_id: int, node_id: int) -> int | None:
    """The newest saved quiz on this node with no all-right attempt."""
    passed = (
        select(QuizAttempt.quiz_id)
        .where(QuizAttempt.user_id == user_id, QuizAttempt.score == QuizAttempt.total)
    )
    return db.scalar(
        select(FixQuiz.id)
        .where(
            FixQuiz.user_id == user_id,
            FixQuiz.node_id == node_id,
            FixQuiz.id.not_in(passed),
        )
        .order_by(FixQuiz.id.desc())
        .limit(1)
    )


def build_review(db: Session, user_id: int, course_id: int) -> Review:
    """The review queue for one course. The caller checks ownership."""
    notebook = build_notebook(db, user_id, course_id)
    on_map = [e for e in notebook.open_items if e.node.map_id == notebook.newest_map_id]
    items = [
        ReviewItem(entry=e, quiz_id=_quiz_to_retake(db, user_id, e.node.id))
        for e in on_map[:MAX_REVIEW_ITEMS]
    ]
    return Review(
        items=items,
        open_count=len(notebook.open_items),
        skipped_count=len(notebook.open_items) - len(on_map),
    )
