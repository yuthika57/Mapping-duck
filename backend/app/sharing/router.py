"""Read-only map sharing: the viewer role (a study partner or TA).

A student shares one of their maps with an email address. Whoever signs in
with that email (usually a viewer account) can open the map and the passages
it cites, and nothing else: not the student's files, other maps,
explanations, flags, quizzes or notebook. Nothing here writes to the map.

Access rules (threat model T6):
- Only the map's owner can share it, list its shares or remove one. Anyone
  else gets 404, as for any other map they do not own.
- A shared map is found by map id AND the signed-in user's email. Without a
  matching share row it is 404, so removing a share cuts access at once.
- The email does not need an account. The answer is the same either way, so
  sharing cannot be used to find out who has an account.
- Logs hold ids and counts, never email addresses (T14).
"""

from __future__ import annotations

import logging
from datetime import datetime

from fastapi import APIRouter, HTTPException, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError

from app.auth.deps import CurrentUser, DbSession
from app.auth.router import _EMAIL
from app.maps.router import MapOut, _map_out, _own_map
from app.models import CourseMap, MapCitation, MapEdge, MapNode, MapShare, Passage
from app.uploads.router import PassageOut, _passage_out

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["sharing"])

MAX_SHARES_PER_MAP = 20


# --- Schemas ---------------------------------------------------------------


class ShareIn(BaseModel):
    email: str = Field(max_length=255)


class ShareOut(BaseModel):
    id: int
    map_id: int
    email: str
    created_at: datetime


class SharedMapSummaryOut(BaseModel):
    map_id: int
    course_name: str
    owner_email: str  # who shared it
    shared_at: datetime
    node_count: int
    edge_count: int


# --- Helpers -----------------------------------------------------------------


def _share_out(share: MapShare) -> ShareOut:
    return ShareOut(id=share.id, map_id=share.map_id, email=share.viewer_email,
                    created_at=share.created_at)


def _shared_map(db: DbSession, email: str, map_id: int) -> CourseMap:
    """A map shared with this email, or 404."""
    record = db.scalar(
        select(CourseMap)
        .join(MapShare, MapShare.map_id == CourseMap.id)
        .where(CourseMap.id == map_id, MapShare.viewer_email == email)
    )
    if record is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Map not found.")
    return record


# --- The owner's side ----------------------------------------------------------


@router.post("/maps/{map_id}/shares", response_model=ShareOut,
             status_code=status.HTTP_201_CREATED)
def create_share(map_id: int, body: ShareIn, user: CurrentUser, db: DbSession,
                 response: Response) -> ShareOut:
    """Share one of your maps, read-only, with an email address. Sharing
    again with the same email returns the existing share (200)."""
    record = _own_map(db, user.id, map_id)
    email = body.email.strip().lower()
    if not _EMAIL.match(email):
        raise HTTPException(422, "Enter a valid email address.")
    if email == user.email:
        raise HTTPException(422, "This map is already yours. Share it with someone else.")

    existing = db.scalar(
        select(MapShare).where(MapShare.map_id == record.id, MapShare.viewer_email == email)
    )
    if existing is not None:
        response.status_code = status.HTTP_200_OK
        return _share_out(existing)
    count = db.scalar(
        select(func.count()).select_from(MapShare).where(MapShare.map_id == record.id)
    )
    if count >= MAX_SHARES_PER_MAP:
        raise HTTPException(
            422, f"A map can be shared with at most {MAX_SHARES_PER_MAP} people. "
                 "Remove someone first.",
        )

    share = MapShare(map_id=record.id, owner_id=user.id, viewer_email=email)
    db.add(share)
    try:
        db.commit()
    except IntegrityError:  # the same share, created at the same moment
        db.rollback()
        existing = db.scalar(
            select(MapShare).where(MapShare.map_id == record.id, MapShare.viewer_email == email)
        )
        response.status_code = status.HTTP_200_OK
        return _share_out(existing)
    db.refresh(share)
    log.info("map shared: map=%d share=%d", record.id, share.id)
    return _share_out(share)


@router.get("/maps/{map_id}/shares", response_model=list[ShareOut])
def list_shares(map_id: int, user: CurrentUser, db: DbSession) -> list[ShareOut]:
    """Who this map is shared with, oldest first."""
    record = _own_map(db, user.id, map_id)
    return [_share_out(s) for s in record.shares]


@router.delete("/shares/{share_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_share(share_id: int, user: CurrentUser, db: DbSession) -> Response:
    """Stop sharing. The viewer loses access at once."""
    share = db.scalar(
        select(MapShare).where(MapShare.id == share_id, MapShare.owner_id == user.id)
    )
    if share is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Share not found.")
    db.delete(share)
    db.commit()
    log.info("map unshared: share=%d", share_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# --- The viewer's side -----------------------------------------------------------


@router.get("/shared-maps", response_model=list[SharedMapSummaryOut])
def list_shared_maps(user: CurrentUser, db: DbSession) -> list[SharedMapSummaryOut]:
    """Maps shared with your email, most recently shared first."""
    shares = db.scalars(
        select(MapShare)
        .where(MapShare.viewer_email == user.email)
        .order_by(MapShare.id.desc())
    )
    return [
        SharedMapSummaryOut(
            map_id=s.map_id, course_name=s.map.course.name, owner_email=s.owner.email,
            shared_at=s.created_at, node_count=len(s.map.nodes), edge_count=len(s.map.edges),
        )
        for s in shares
    ]


@router.get("/shared-maps/{map_id}", response_model=MapOut)
def get_shared_map(map_id: int, user: CurrentUser, db: DbSession) -> MapOut:
    """A map shared with you, read-only: its nodes, edges and citations."""
    record = _shared_map(db, user.email, map_id)
    return _map_out(db, record)


@router.get("/shared-maps/{map_id}/passages/{passage_id}", response_model=PassageOut)
def get_shared_passage(
    map_id: int, passage_id: str, user: CurrentUser, db: DbSession
) -> PassageOut:
    """One passage a shared map cites. Passages the map does not cite stay
    private, even from the same course."""
    record = _shared_map(db, user.email, map_id)
    if not passage_id.startswith("p") or not passage_id[1:].isdigit():
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Passage not found.")
    pid = int(passage_id[1:])
    node_cites = (
        select(MapCitation.id)
        .join(MapNode, MapCitation.node_id == MapNode.id)
        .where(MapNode.map_id == record.id, MapCitation.passage_id == pid)
    )
    edge_cites = (
        select(MapCitation.id)
        .join(MapEdge, MapCitation.edge_id == MapEdge.id)
        .where(MapEdge.map_id == record.id, MapCitation.passage_id == pid)
    )
    cited = db.scalar(select(node_cites.exists())) or db.scalar(select(edge_cites.exists()))
    passage = db.get(Passage, pid) if cited else None
    if passage is None or passage.user_id != record.user_id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Passage not found.")
    return _passage_out(passage)

