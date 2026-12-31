"""Concept maps: build a cited map of a course's materials, and read it back.

Every query is scoped to the signed-in user (threat model T6): another
user's course or map answers 404. The model only ever sees the signed-in
student's passages, and the validator drops any node, edge or citation that
does not quote one of them (T1, T4). Failures of the model become a clear
message, never a crash. Logs hold counts only, never student text (T14).
"""

from __future__ import annotations

import hashlib
import logging
from collections.abc import Iterable
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import func, select

from app.ai import (
    Citation,
    ModelClient,
    ModelError,
    ModelUnavailableError,
    get_model_client,
)
from app.ai.concept_map import build_concept_map
from app.auth.deps import CurrentUser, DbSession
from app.auth.ratelimit import COST_MAP, model_quota, spend_model_quota
from app.models import (
    CourseMap,
    Document,
    MapCitation,
    MapEdge,
    MapNode,
    MapSource,
    Passage,
)
from app.uploads.router import _own_course, course_passages

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["maps"])

MAX_MAPS_PER_COURSE = 20
MAX_SOURCE_FILES = 500  # far above any real course; bounds the request body


def model_client() -> ModelClient:
    """FastAPI dependency for the model. Tests override it with a mock."""
    try:
        return get_model_client()
    except Exception:  # for example no Google Cloud project or credentials
        log.exception("could not create the model client")
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "The AI service is not available right now. Try again later.",
        ) from None


ModelClientDep = Annotated[ModelClient, Depends(model_client)]


# --- Schemas ---------------------------------------------------------------


class CitationOut(BaseModel):
    passage_id: str  # "p42", the same id GET /api/passages/{id} takes
    location: str  # e.g. "week5-slides.pptx, slide 18"
    quote: str


class NodeOut(BaseModel):
    id: str  # "n1", unique within the map
    label: str
    summary: str
    confidence: float
    check_this: bool  # low confidence: show faded
    citations: list[CitationOut]


class EdgeOut(BaseModel):
    edge_id: int  # stable server identity within this exact saved map
    source: str  # node id
    target: str  # node id
    relation: str  # read as "<source> <relation> <target>"
    confidence: float
    citations: list[CitationOut]


class BuildMapIn(BaseModel):
    # The files to build from. Omitted (or null): every file in the course.
    document_ids: list[int] | None = Field(default=None, max_length=MAX_SOURCE_FILES)


class MapSourceOut(BaseModel):
    document_id: int | None  # null once the file is deleted
    filename: str
    deleted: bool  # the file is gone, so the map is stale


class MapSummaryOut(BaseModel):
    id: int
    course_id: int
    created_at: datetime
    node_count: int
    edge_count: int
    stale: bool  # the map's files changed (or were deleted) after it was built


class MapOut(MapSummaryOut):
    removed_count: int  # nodes, edges and citations the validator removed
    # The files the map was built from. Null for maps built before sources
    # were saved: those were built from (and still use) every course file.
    sources: list[MapSourceOut] | None
    nodes: list[NodeOut]
    edges: list[EdgeOut]


# --- Helpers -----------------------------------------------------------------


def _passages_hash(passage_ids: Iterable[str]) -> str:
    return hashlib.sha256(",".join(sorted(passage_ids)).encode()).hexdigest()


def _current_hash(db: DbSession, user_id: int, course_id: int) -> str:
    """Hash of every passage in the course (for contradiction checks, and
    for maps built before sources were saved)."""
    ids = db.scalars(
        select(Passage.id).where(Passage.course_id == course_id, Passage.user_id == user_id)
    )
    return _passages_hash(f"p{i}" for i in ids)


def _source_document_ids(record: CourseMap) -> list[int]:
    return [s.document_id for s in record.sources if s.document_id is not None]


def _map_passage_query(record: CourseMap):
    query = select(Passage).where(
        Passage.course_id == record.course_id, Passage.user_id == record.user_id
    )
    if record.sources:  # else built before sources were saved: every file
        query = query.where(Passage.document_id.in_(_source_document_ids(record)))
    return query


def map_passages(db: DbSession, record: CourseMap) -> dict[str, str]:
    """{passage_id: text} of the files this map was built from, for compare,
    the follow-up question and recheck: feedback and citations stay within
    the files the student chose. Scoped to the map's owner."""
    rows = db.scalars(_map_passage_query(record).order_by(Passage.document_id, Passage.ordinal))
    return {p.public_id: p.text for p in rows}


def map_current_hash(db: DbSession, record: CourseMap) -> str:
    """The hash `record.passages_hash` must equal for the map to be current.
    Adding a file the map was not built from leaves it current; changing or
    deleting one of its files makes it stale."""
    ids = db.scalars(_map_passage_query(record).with_only_columns(Passage.id))
    return _passages_hash(f"p{i}" for i in ids)


def _own_map(db: DbSession, user_id: int, map_id: int) -> CourseMap:
    record = db.scalar(
        select(CourseMap).where(CourseMap.id == map_id, CourseMap.user_id == user_id)
    )
    if record is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Map not found.")
    return record


def _citations_out(citations: list[MapCitation]) -> list[CitationOut]:
    # A citation's passage can be gone if its file was deleted; skip it
    # (the map is then stale, and the UI offers a rebuild).
    return [
        CitationOut(passage_id=c.passage.public_id, location=c.passage.location, quote=c.quote)
        for c in citations
        if c.passage is not None
    ]


def _summary_out(record: CourseMap, current_hash: str) -> MapSummaryOut:
    return MapSummaryOut(
        id=record.id, course_id=record.course_id, created_at=record.created_at,
        node_count=len(record.nodes), edge_count=len(record.edges),
        stale=record.passages_hash != current_hash,
    )


def _sources_out(db: DbSession, record: CourseMap) -> list[MapSourceOut] | None:
    if not record.sources:
        return None
    ids = _source_document_ids(record)
    # Checked against the table, not only the null: SQLite (the tests) does
    # not apply ON DELETE SET NULL.
    present = set(db.scalars(select(Document.id).where(Document.id.in_(ids)))) if ids else set()
    return [
        MapSourceOut(
            document_id=s.document_id if s.document_id in present else None,
            filename=s.filename,
            deleted=s.document_id not in present,
        )
        for s in record.sources
    ]


def _map_out(db: DbSession, record: CourseMap) -> MapOut:
    return MapOut(
        **_summary_out(record, map_current_hash(db, record)).model_dump(),
        removed_count=record.removed_count,
        sources=_sources_out(db, record),
        nodes=[
            NodeOut(id=n.key, label=n.label, summary=n.summary, confidence=n.confidence,
                    check_this=n.check_this, citations=_citations_out(n.citations))
            for n in record.nodes
        ],
        edges=[
            EdgeOut(edge_id=e.id, source=e.source.key, target=e.target.key, relation=e.relation,
                    confidence=e.confidence, citations=_citations_out(e.citations))
            for e in record.edges
        ],
    )


def _citation_rows(citations: list[Citation]) -> list[MapCitation]:
    # The validator only keeps citations of passages in the scoped mapping,
    # whose keys are "p<id>", so the int() cannot fail.
    return [MapCitation(passage_id=int(c.passage_id[1:]), quote=c.quote) for c in citations]


# --- Endpoints ---------------------------------------------------------------


@router.post(
    "/courses/{course_id}/maps", response_model=MapOut, status_code=status.HTTP_201_CREATED
)
def build_map(
    course_id: int, user: CurrentUser, db: DbSession, client: ModelClientDep,
    body: BuildMapIn | None = None,
) -> MapOut:
    """Build a new concept map from the chosen files (all of the course's
    files when none are given) and save it with the files it used."""
    course = _own_course(db, user.id, course_id)
    count = db.scalar(
        select(func.count()).select_from(CourseMap)
        .where(CourseMap.course_id == course.id, CourseMap.user_id == user.id)
    )
    if count >= MAX_MAPS_PER_COURSE:
        raise HTTPException(422, "This course has reached the limit on saved maps. "
                                 "Delete an old map first.")
    documents = list(db.scalars(
        select(Document)
        .where(Document.course_id == course.id, Document.user_id == user.id)
        .order_by(Document.id)
    ))
    chosen_ids = body.document_ids if body is not None else None
    if chosen_ids is not None:
        wanted = set(chosen_ids)
        if not wanted:
            raise HTTPException(422, "Choose at least one file to build your map from.")
        documents = [d for d in documents if d.id in wanted]
        if len(documents) != len(wanted):
            raise HTTPException(
                422, "One of the chosen files is no longer in this course. "
                     "Reload your files and choose again.",
            )
    rows = list(db.scalars(
        select(Passage)
        .where(
            Passage.course_id == course.id, Passage.user_id == user.id,
            Passage.document_id.in_([d.id for d in documents]),
        )
        .order_by(Passage.document_id, Passage.ordinal)
    ))
    passages = {p.public_id: p.text for p in rows}
    if not passages:
        if chosen_ids is not None and course_passages(db, user.id, course.id):
            raise HTTPException(
                422, "The chosen files have no readable text. Choose other files."
            )
        raise HTTPException(422, "Upload slides or notes to this course before building a map.")
    used = {p.document_id for p in rows}  # files with no readable text add nothing

    spend_model_quota(user.id, COST_MAP)  # T11: before the call, so failures count too
    try:
        result = build_concept_map(client, passages)
    except ValueError:
        # The only ValueError left here is input over MAX_INPUT_CHARS.
        model_quota.refund(user.id, COST_MAP)  # refused before any model call
        raise HTTPException(
            413, "These materials are too long to map at once. "
                 "Remove some files from this course and try again.",
        ) from None
    except ModelUnavailableError:
        raise HTTPException(
            503, "The AI service is slow or unavailable right now. Try again in a minute.",
        ) from None
    except ModelError:  # ModelOutputError, or any other model failure
        raise HTTPException(
            502, "The AI returned a map we could not use. Try building it again.",
        ) from None

    built = result.concept_map
    log.info(
        "map built: course=%d passages=%d nodes=%d edges=%d check_this=%d removed=%d",
        course.id, len(passages), len(built.nodes), len(built.edges),
        len(result.check_this), len(result.issues),
    )
    if not built.nodes:
        raise HTTPException(
            502, "We could not build a map backed by your materials. Try again, or "
                 "check that your files contain readable text.",
        )

    record = CourseMap(
        user_id=user.id, course_id=course.id, passages_hash=_passages_hash(passages),
        passage_count=len(passages), removed_count=len(result.issues),
        sources=[
            MapSource(document_id=d.id, filename=d.filename) for d in documents if d.id in used
        ],
    )
    # Renumber node ids ("n1", "n2", ...) so whatever ids the model chose,
    # stored keys are short and unique.
    rows: dict[str, MapNode] = {}
    for number, node in enumerate(built.nodes, start=1):
        rows[node.id] = MapNode(
            key=f"n{number}", label=node.label, summary=node.summary,
            confidence=node.confidence, check_this=node.id in result.check_this,
            citations=_citation_rows(node.citations),
        )
        record.nodes.append(rows[node.id])
    for edge in built.edges:  # the validator removed edges to missing nodes
        record.edges.append(MapEdge(
            source=rows[edge.source], target=rows[edge.target], relation=edge.relation,
            confidence=edge.confidence, citations=_citation_rows(edge.citations),
        ))
    db.add(record)
    db.commit()
    db.refresh(record)
    return _map_out(db, record)


@router.get("/courses/{course_id}/maps", response_model=list[MapSummaryOut])
def list_maps(course_id: int, user: CurrentUser, db: DbSession) -> list[MapSummaryOut]:
    """The course's saved maps, newest first."""
    course = _own_course(db, user.id, course_id)
    rows = db.scalars(
        select(CourseMap)
        .where(CourseMap.course_id == course.id, CourseMap.user_id == user.id)
        .order_by(CourseMap.id.desc())
    )
    return [_summary_out(r, map_current_hash(db, r)) for r in rows]


@router.get("/maps/{map_id}", response_model=MapOut)
def get_map(map_id: int, user: CurrentUser, db: DbSession) -> MapOut:
    return _map_out(db, _own_map(db, user.id, map_id))


@router.delete("/maps/{map_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_map(map_id: int, user: CurrentUser, db: DbSession) -> Response:
    db.delete(_own_map(db, user.id, map_id))
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)
