"""Contradiction checks: where a course's notes and its slides disagree.

POST /api/courses/{id}/contradiction-checks compares the student's notes
files with their slides and syllabus and saves what it finds. Each
contradiction cites one passage from each side. The duck never says which
side is right: PATCH /api/contradictions/{id} records the student's choice
(trust the notes, trust the materials, or ask at office hours).

Every query is scoped to the signed-in user (threat model T6). The model
sees only this student's passages of this course, and the validator drops
any citation outside them or on the wrong side (T1, T4). Logs hold counts
only (T14).
"""

from __future__ import annotations

import logging
from datetime import datetime
from typing import Literal

from fastapi import APIRouter, HTTPException, Response, status
from pydantic import BaseModel
from sqlalchemy import func, select

from app.ai import Citation, ModelError, ModelUnavailableError
from app.ai.contradictions import find_contradictions
from app.auth.deps import CurrentUser, DbSession
from app.auth.ratelimit import COST_CONTRADICTION_CHECK, model_quota, spend_model_quota
from app.auth.security import utcnow
from app.maps.router import ModelClientDep, _current_hash, _passages_hash
from app.models import ContradictionCheck, ContradictionItem, Document, Passage
from app.uploads.router import _own_course

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["contradictions"])

# Each check is a long model call and spends from the per-user model budget
# (threat model T11); this also caps how many checks a course keeps.
MAX_CHECKS_PER_COURSE = 20

Resolution = Literal["trust_notes", "trust_materials", "office_hours"]


# --- Schemas ---------------------------------------------------------------


class SideOut(BaseModel):
    claim: str  # what this side says, in one neutral sentence
    passage_id: str | None  # "p42"; None if the file was deleted after the check
    location: str | None  # e.g. "my-notes.txt" or "week5-slides.pdf, page 18"
    quote: str


class ContradictionOut(BaseModel):
    id: int
    topic: str
    notes: SideOut
    materials: SideOut  # slides or syllabus
    confidence: float
    resolution: Resolution | None  # None until the student chooses
    resolved_at: datetime | None


class CheckOut(BaseModel):
    id: int
    course_id: int
    created_at: datetime
    stale: bool  # the course's files changed after this check
    notes_count: int  # passages compared on each side
    materials_count: int
    removed_count: int  # contradictions the validator removed
    contradictions: list[ContradictionOut]


class ResolutionIn(BaseModel):
    # null clears an earlier choice.
    resolution: Resolution | None


# --- Helpers -----------------------------------------------------------------


def _split_passages(
    db: DbSession, user_id: int, course_id: int
) -> tuple[dict[str, str], dict[str, str]]:
    """({id: text} of notes passages, {id: text} of slides and syllabus
    passages) for one student's course."""
    rows = db.execute(
        select(Passage, Document.kind)
        .join(Document, Passage.document_id == Document.id)
        .where(Passage.course_id == course_id, Passage.user_id == user_id)
        .order_by(Passage.document_id, Passage.ordinal)
    )
    notes: dict[str, str] = {}
    materials: dict[str, str] = {}
    for passage, kind in rows:
        (notes if kind == "notes" else materials)[passage.public_id] = passage.text
    return notes, materials


def _own_check(db: DbSession, user_id: int, check_id: int) -> ContradictionCheck:
    check = db.scalar(
        select(ContradictionCheck)
        .where(ContradictionCheck.id == check_id, ContradictionCheck.user_id == user_id)
    )
    if check is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Contradiction check not found.")
    return check


def _side(claim: str, passage: Passage | None, quote: str) -> SideOut:
    return SideOut(
        claim=claim, quote=quote,
        passage_id=passage.public_id if passage else None,
        location=passage.location if passage else None,
    )


def _item_out(item: ContradictionItem) -> ContradictionOut:
    return ContradictionOut(
        id=item.id, topic=item.topic, confidence=item.confidence,
        notes=_side(item.notes_claim, item.notes_passage, item.notes_quote),
        materials=_side(item.materials_claim, item.materials_passage, item.materials_quote),
        resolution=item.resolution, resolved_at=item.resolved_at,
    )


def _check_out(check: ContradictionCheck, current_hash: str) -> CheckOut:
    return CheckOut(
        id=check.id, course_id=check.course_id, created_at=check.created_at,
        stale=check.passages_hash != current_hash,
        notes_count=check.notes_count, materials_count=check.materials_count,
        removed_count=check.removed_count,
        contradictions=[_item_out(i) for i in check.items],
    )


def _passage_pk(citation: Citation) -> int:
    # The validator only keeps citations of passages in the scoped mappings,
    # whose keys are "p<id>", so the int() cannot fail.
    return int(citation.passage_id[1:])


# --- Endpoints ---------------------------------------------------------------


@router.post(
    "/courses/{course_id}/contradiction-checks",
    response_model=CheckOut,
    status_code=status.HTTP_201_CREATED,
)
def run_check(
    course_id: int, user: CurrentUser, db: DbSession, client: ModelClientDep
) -> CheckOut:
    """Compare the course's notes with its slides and syllabus, and save the result."""
    course = _own_course(db, user.id, course_id)
    count = db.scalar(
        select(func.count()).select_from(ContradictionCheck)
        .where(ContradictionCheck.course_id == course.id, ContradictionCheck.user_id == user.id)
    )
    if count >= MAX_CHECKS_PER_COURSE:
        raise HTTPException(422, "This course has reached the limit on saved checks. "
                                 "Delete an old check first.")
    notes, materials = _split_passages(db, user.id, course.id)
    if not notes or not materials:
        raise HTTPException(
            422, "Upload at least one notes file and one slides or syllabus file "
                 "to this course to check them against each other.",
        )

    spend_model_quota(user.id, COST_CONTRADICTION_CHECK)  # T11: failures count too
    try:
        result = find_contradictions(client, notes, materials)
    except ValueError:
        # Both sides are non-empty and disjoint, so this is the size cap.
        model_quota.refund(user.id, COST_CONTRADICTION_CHECK)  # no model call made
        raise HTTPException(
            413, "These materials are too long to check at once. "
                 "Remove some files from this course and try again.",
        ) from None
    except ModelUnavailableError:
        raise HTTPException(
            503, "The AI service is slow or unavailable right now. Try again in a minute.",
        ) from None
    except ModelError:
        raise HTTPException(
            502, "The AI returned a result we could not use. Try the check again.",
        ) from None

    found = result.report.contradictions
    log.info(
        "contradiction check: course=%d notes=%d materials=%d found=%d removed=%d",
        course.id, len(notes), len(materials), len(found), len(result.issues),
    )
    # No contradictions is a normal result (the sources agree), so it is saved too.
    check = ContradictionCheck(
        user_id=user.id, course_id=course.id,
        # Hashes notes + materials only, while `stale` compares against
        # _current_hash (every passage in the course). They match because every
        # document kind (DOC_KINDS) is notes, slides or syllabus. If a new kind
        # is added, hash it here too, or every check will show as stale.
        passages_hash=_passages_hash([*notes, *materials]),
        notes_count=len(notes), materials_count=len(materials),
        removed_count=len(result.issues),
        items=[
            ContradictionItem(
                user_id=user.id, topic=c.topic, confidence=c.confidence,
                notes_claim=c.notes_claim, notes_quote=c.notes_citation.quote,
                notes_passage_id=_passage_pk(c.notes_citation),
                materials_claim=c.materials_claim, materials_quote=c.materials_citation.quote,
                materials_passage_id=_passage_pk(c.materials_citation),
            )
            for c in found
        ],
    )
    db.add(check)
    db.commit()
    db.refresh(check)
    return _check_out(check, check.passages_hash)


@router.get(
    "/courses/{course_id}/contradiction-checks/latest", response_model=CheckOut
)
def latest_check(course_id: int, user: CurrentUser, db: DbSession) -> CheckOut:
    """The course's newest check, or 404 if it has none yet."""
    course = _own_course(db, user.id, course_id)
    check = db.scalar(
        select(ContradictionCheck)
        .where(ContradictionCheck.course_id == course.id, ContradictionCheck.user_id == user.id)
        .order_by(ContradictionCheck.id.desc())
        .limit(1)
    )
    if check is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No contradiction check yet.")
    return _check_out(check, _current_hash(db, user.id, course.id))


@router.get("/contradiction-checks/{check_id}", response_model=CheckOut)
def get_check(check_id: int, user: CurrentUser, db: DbSession) -> CheckOut:
    check = _own_check(db, user.id, check_id)
    return _check_out(check, _current_hash(db, user.id, check.course_id))


@router.delete("/contradiction-checks/{check_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_check(check_id: int, user: CurrentUser, db: DbSession) -> Response:
    db.delete(_own_check(db, user.id, check_id))
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.patch("/contradictions/{item_id}", response_model=ContradictionOut)
def resolve(
    item_id: int, body: ResolutionIn, user: CurrentUser, db: DbSession
) -> ContradictionOut:
    """Record which side the student trusts, or that they will ask at office hours."""
    item = db.scalar(
        select(ContradictionItem)
        .where(ContradictionItem.id == item_id, ContradictionItem.user_id == user.id)
    )
    if item is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Contradiction not found.")
    item.resolution = body.resolution
    item.resolved_at = utcnow() if body.resolution else None
    db.commit()
    return _item_out(item)
