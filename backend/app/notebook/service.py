"""The duck's notebook, worked out from what is already saved.

There is no notebook table. A concept's notebook state comes from two kinds
of saved events, read in time order:

- compare flags (app/explain): `incorrect` (red) or `missing` (gray) opens
  the concept; `correct` (green) fixes it. `not_covered` says nothing about
  the student, so it is skipped, and so is a flag the student disputed.
- fix-quiz attempts (app/quizzes): an attempt fixes a concept when every
  question on that concept is answered right. A wrong answer does not open
  a concept, but it makes an open one rank as weaker.

The latest event wins, so a concept can open, get fixed, and open again.

Concepts are matched by label (case and spacing ignored), not by node id,
because rebuilding the map after a re-upload makes new nodes: a concept the
student got wrong on the old map stays in the notebook on the new one.

Every query is scoped to the student (threat model T6). This module never
logs student text (T14).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import (
    CourseMap,
    Explanation,
    ExplanationFlag,
    FixQuiz,
    MapNode,
    QuizAttempt,
)

OPEN_STATUSES = {"incorrect": "red", "missing": "gray"}


def concept_key(label: str) -> str:
    """"Write-through", "write-through " and "WRITE-THROUGH" are one concept."""
    return " ".join(label.lower().split())


@dataclass
class Entry:
    """One concept in the notebook, built up while the events are replayed."""

    key: str
    label: str
    node: MapNode  # the newest node with this label (where the fix quiz goes)
    open: bool = False
    color: str | None = None  # "red" or "gray" while open
    flag: ExplanationFlag | None = None  # the flag that opened it most recently
    opened_at: datetime | None = None  # start of the current open stretch
    fixed_at: datetime | None = None
    red_count: int = 0  # every red flag, over all time
    gray_count: int = 0
    quiz_misses: int = 0  # wrong quiz answers on this concept
    correct: bool = False  # the latest open-or-fix event was a fix

    @property
    def weakness(self) -> int:
        # Red counts double: a wrong idea is worse than a missing one.
        return 2 * self.red_count + self.gray_count + self.quiz_misses


@dataclass
class Notebook:
    open_items: list[Entry] = field(default_factory=list)  # weakest first
    fixed_items: list[Entry] = field(default_factory=list)  # most recently fixed first
    newest_map_id: int | None = None  # the course's newest map, if it has one
    # Progress on the newest map: its concepts (by label) and how many of them
    # the student got right most recently (a green flag or a passed quiz
    # question), whether or not they were ever in the notebook.
    concept_count: int = 0
    correct_count: int = 0


@dataclass
class _Event:
    at: datetime
    order: int  # breaks ties in `at`: flags before quiz attempts, then by id
    kind: str  # "open", "fix" or "miss"
    node: MapNode
    flag: ExplanationFlag | None = None


def _flag_events(db: Session, user_id: int, course_id: int) -> list[_Event]:
    rows = db.execute(
        select(ExplanationFlag, Explanation.created_at)
        .join(Explanation, ExplanationFlag.explanation_id == Explanation.id)
        .where(Explanation.user_id == user_id, Explanation.course_id == course_id)
        .order_by(Explanation.id, ExplanationFlag.id)
    ).all()
    events = []
    for flag, created_at in rows:
        if flag.disputed_at is not None:
            continue  # the student disputed it; do not hold it against them
        if flag.status in OPEN_STATUSES:
            kind = "open"
        elif flag.status == "correct":
            kind = "fix"
        else:
            continue  # not_covered: the materials are silent, not the student
        events.append(_Event(created_at, flag.id, kind, flag.node, flag))
    return events


def _quiz_events(db: Session, user_id: int, course_id: int) -> list[_Event]:
    rows = db.execute(
        select(QuizAttempt, FixQuiz)
        .join(FixQuiz, QuizAttempt.quiz_id == FixQuiz.id)
        .join(CourseMap, FixQuiz.map_id == CourseMap.id)
        .where(QuizAttempt.user_id == user_id, CourseMap.course_id == course_id)
        .order_by(QuizAttempt.id)
    ).all()
    events = []
    for attempt, quiz in rows:
        nodes = {n.key: n for n in quiz.map.nodes}
        # Group this attempt's answers by the concept each question tests.
        right: dict[str, int] = {}
        wrong: dict[str, int] = {}
        for question, chosen in zip(quiz.questions, attempt.answers, strict=False):
            if question.node_key not in nodes:
                continue
            if chosen == question.answer_index:
                right[question.node_key] = right.get(question.node_key, 0) + 1
            else:
                wrong[question.node_key] = wrong.get(question.node_key, 0) + 1
        # 10**9 keeps attempts after flags that share the same timestamp.
        order = 10**9 + attempt.id
        for key in right.keys() | wrong.keys():
            node = nodes[key]
            for _ in range(wrong.get(key, 0)):
                events.append(_Event(attempt.created_at, order, "miss", node))
            if key not in wrong:
                events.append(_Event(attempt.created_at, order, "fix", node))
    return events


def _newest_map(db: Session, user_id: int, course_id: int) -> CourseMap | None:
    return db.scalar(
        select(CourseMap)
        .where(CourseMap.user_id == user_id, CourseMap.course_id == course_id)
        .order_by(CourseMap.id.desc())
        .limit(1)
    )


def build_notebook(db: Session, user_id: int, course_id: int) -> Notebook:
    """The student's notebook for one course. The caller checks ownership."""
    events = _flag_events(db, user_id, course_id) + _quiz_events(db, user_id, course_id)
    events.sort(key=lambda e: (e.at, e.order))
    newest_map = _newest_map(db, user_id, course_id)
    newest = {concept_key(n.label): n for n in newest_map.nodes} if newest_map else {}

    entries: dict[str, Entry] = {}
    for event in events:
        key = concept_key(event.node.label)
        entry = entries.get(key)
        if entry is None:
            entry = Entry(key=key, label=event.node.label, node=event.node)
            entries[key] = entry
        if event.kind == "open":
            color = OPEN_STATUSES[event.flag.status]
            if color == "red":
                entry.red_count += 1
            else:
                entry.gray_count += 1
            if not entry.open:
                entry.opened_at = event.at
            entry.open, entry.color, entry.flag = True, color, event.flag
            entry.fixed_at = None
            entry.correct = False
        elif event.kind == "fix":
            if entry.open:
                entry.fixed_at = event.at
            entry.open, entry.color = False, None
            entry.correct = True
        else:  # "miss"
            entry.quiz_misses += 1

    notebook = Notebook(
        newest_map_id=newest_map.id if newest_map else None,
        concept_count=len(newest),
    )
    for entry in entries.values():
        if entry.key in newest:  # point at the current map when the concept is on it
            entry.node = newest[entry.key]
            entry.label = entry.node.label
            if entry.correct:
                notebook.correct_count += 1
        if entry.open:
            notebook.open_items.append(entry)
        elif entry.fixed_at is not None:  # was in the notebook once, now fixed
            notebook.fixed_items.append(entry)

    # Weakest first: red before gray, then the higher weakness score, then
    # the one that has been open longest.
    notebook.open_items.sort(
        key=lambda e: (e.color != "red", -e.weakness, e.opened_at, e.label)
    )
    notebook.fixed_items.sort(key=lambda e: e.fixed_at, reverse=True)
    return notebook
