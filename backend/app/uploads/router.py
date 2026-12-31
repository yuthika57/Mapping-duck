"""Courses, uploads and passages.

Every query is scoped by the signed-in user's id. Another user's course,
document or passage answers 404 (not 403), so IDs reveal nothing.
"""

from __future__ import annotations

import hashlib
import logging
import os
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Annotated

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Response,
    UploadFile,
    status,
)
from pydantic import BaseModel, Field
from sqlalchemy import select

from app.ai.client import ModelClient, ModelError, get_model_client
from app.ai.embeddings import EmbeddingClient, get_embedding_client
from app.auth.deps import CurrentUser, DbSession
from app.auth.ratelimit import COST_OCR, spend_model_quota
from app.models import DOC_KINDS, ROLE_VIEWER, Course, Document, Passage
from app.search.service import embed_after_upload
from app.uploads.ocr import read_images
from app.uploads.parser import (
    UNSUPPORTED_TYPE,
    ParseError,
    UnitImages,
    file_type_for,
    parse,
)

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["courses"])

OCR_UNAVAILABLE = (
    "This file has scanned pages or image-only slides, and the duck could not "
    "read them right now. Try again in a few minutes, or upload a text-based copy."
)


def ocr_model() -> Callable[[], ModelClient]:
    """FastAPI dependency: how to get the model that reads scanned pages.
    A factory, so uploads with text never build a model client (and keep
    working without Google Cloud credentials). Tests override it."""
    return get_model_client

MAX_UPLOAD_BYTES = 20 * 1024 * 1024
MAX_COURSES_PER_USER = 50
MAX_DOCUMENTS_PER_COURSE = 40


def upload_dir() -> Path:
    return Path(os.getenv("UPLOAD_DIR", "/data/uploads"))


# --- Schemas ---------------------------------------------------------------


class CourseIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)


class CourseOut(BaseModel):
    id: int
    name: str
    document_count: int


class DocumentOut(BaseModel):
    id: int
    course_id: int
    filename: str
    file_type: str
    kind: str
    size_bytes: int
    unit_count: int
    passage_count: int
    # Pages or slides whose text the model read from pictures, and picture-only
    # pages past the per-file limit that were not read. Only set in the upload
    # response, so the page can suggest checking or splitting the file.
    ocr_units: int = 0
    ocr_skipped: int = 0


class PassageOut(BaseModel):
    id: str  # "p42": what the model cites
    document_id: int
    unit: int | None
    location: str
    text: str


def _course_out(c: Course) -> CourseOut:
    return CourseOut(id=c.id, name=c.name, document_count=len(c.documents))


def _doc_out(d: Document) -> DocumentOut:
    return DocumentOut(
        id=d.id, course_id=d.course_id, filename=d.filename, file_type=d.file_type,
        kind=d.kind, size_bytes=d.size_bytes, unit_count=d.unit_count,
        passage_count=len(d.passages),
    )


def _passage_out(p: Passage) -> PassageOut:
    return PassageOut(id=p.public_id, document_id=p.document_id, unit=p.unit,
                      location=p.location, text=p.text)


def _own_course(db: DbSession, user_id: int, course_id: int) -> Course:
    course = db.scalar(select(Course).where(Course.id == course_id, Course.user_id == user_id))
    if course is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Course not found.")
    return course


def _own_document(db: DbSession, user_id: int, document_id: int) -> Document:
    doc = db.scalar(
        select(Document).where(Document.id == document_id, Document.user_id == user_id)
    )
    if doc is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Document not found.")
    return doc


def _delete_file(path: str) -> None:
    try:
        Path(path).unlink(missing_ok=True)
    except OSError:
        pass  # the database row is what matters; a stray file is harmless


def _display_name(filename: str) -> str:
    # Keep only the last path part and printable characters.
    name = filename.replace("\\", "/").rsplit("/", 1)[-1]
    name = "".join(ch for ch in name if ch.isprintable()).strip()
    return name[:200] or "upload"


def _unit_label(file_type: str) -> str:
    return {"pdf": "page", "pptx": "slide"}.get(file_type, "")


# --- Courses -----------------------------------------------------------------


@router.get("/courses", response_model=list[CourseOut])
def list_courses(user: CurrentUser, db: DbSession) -> list[CourseOut]:
    rows = db.scalars(select(Course).where(Course.user_id == user.id).order_by(Course.id))
    return [_course_out(c) for c in rows]


@router.post("/courses", response_model=CourseOut, status_code=status.HTTP_201_CREATED)
def create_course(body: CourseIn, user: CurrentUser, db: DbSession) -> CourseOut:
    if user.role == ROLE_VIEWER:
        # Every piece of student data hangs off a course, so a viewer who
        # cannot make one has nothing of their own: only maps shared with them.
        raise HTTPException(status.HTTP_403_FORBIDDEN,
                            "Viewer accounts can only open maps shared with them.")
    name = body.name.strip()
    if not name:
        raise HTTPException(422, "Give the course a name.")
    count = len(db.scalars(select(Course.id).where(Course.user_id == user.id)).all())
    if count >= MAX_COURSES_PER_USER:
        raise HTTPException(422, "You have reached the limit on courses. Delete one first.")
    course = Course(user_id=user.id, name=name)
    db.add(course)
    db.commit()
    db.refresh(course)
    return _course_out(course)


@router.get("/courses/{course_id}", response_model=CourseOut)
def get_course(course_id: int, user: CurrentUser, db: DbSession) -> CourseOut:
    return _course_out(_own_course(db, user.id, course_id))


@router.delete("/courses/{course_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_course(course_id: int, user: CurrentUser, db: DbSession) -> Response:
    course = _own_course(db, user.id, course_id)
    paths = [d.storage_path for d in course.documents]
    db.delete(course)  # cascades to documents and passages
    db.commit()
    for path in paths:
        _delete_file(path)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# --- Documents -----------------------------------------------------------------


@router.get("/courses/{course_id}/documents", response_model=list[DocumentOut])
def list_documents(course_id: int, user: CurrentUser, db: DbSession) -> list[DocumentOut]:
    course = _own_course(db, user.id, course_id)
    return [_doc_out(d) for d in sorted(course.documents, key=lambda d: d.id)]


@router.post(
    "/courses/{course_id}/documents",
    response_model=DocumentOut,
    status_code=status.HTTP_201_CREATED,
)
def upload_document(
    course_id: int,
    user: CurrentUser,
    db: DbSession,
    embedder: Annotated[EmbeddingClient, Depends(get_embedding_client)],
    make_ocr_model: Annotated[Callable[[], ModelClient], Depends(ocr_model)],
    file: Annotated[UploadFile, File()],
    kind: Annotated[str | None, Form()] = None,
) -> DocumentOut:
    course = _own_course(db, user.id, course_id)
    if len(course.documents) >= MAX_DOCUMENTS_PER_COURSE:
        raise HTTPException(422, "This course has reached the limit on files.")

    filename = _display_name(file.filename or "")
    file_type = file_type_for(filename)
    if file_type is None:
        raise HTTPException(415, UNSUPPORTED_TYPE)
    if kind is None:
        kind = "slides" if file_type == "pptx" else "notes"
    if kind not in DOC_KINDS:
        raise HTTPException(422, "Choose syllabus, slides or notes for this file.")

    data = file.file.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, "This file is larger than 20 MB.")
    if not data:
        raise HTTPException(422, "This file is empty.")

    def read_scans(units: list[UnitImages]) -> dict[int | None, str]:
        try:
            model = make_ocr_model()
        except Exception:  # for example no Google Cloud project or credentials
            log.exception("could not create the model client for scanned pages")
            raise HTTPException(503, OCR_UNAVAILABLE) from None
        try:
            return read_images(
                model, units, before_call=lambda: spend_model_quota(user.id, COST_OCR)
            )
        except ModelError:
            raise HTTPException(503, OCR_UNAVAILABLE) from None

    try:
        parsed = parse(data, file_type, read_images=read_scans)
    except ParseError as err:
        raise HTTPException(422, str(err)) from None

    folder = upload_dir() / str(user.id)
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{uuid.uuid4().hex}.{file_type}"
    path.write_bytes(data)

    doc = Document(
        user_id=user.id, course_id=course.id, filename=filename, file_type=file_type,
        kind=kind, size_bytes=len(data), sha256=hashlib.sha256(data).hexdigest(),
        storage_path=str(path), unit_count=parsed.unit_count,
    )
    label = _unit_label(file_type)
    for ordinal, piece in enumerate(parsed.passages):
        if label:
            location = f"{filename}, {label} {piece.unit}"
        elif piece.section:  # Word: the heading, since pages are not reliable
            location = f"{filename}, {piece.section}"
        elif file_type == "docx":
            location = f"{filename}, passage {ordinal + 1}"
        else:
            location = filename
        doc.passages.append(Passage(
            user_id=user.id, course_id=course.id, ordinal=ordinal,
            unit=piece.unit, location=location[:300], text=piece.text,
        ))
    db.add(doc)
    try:
        db.commit()
    except Exception:
        db.rollback()
        _delete_file(str(path))
        raise
    db.refresh(doc)
    # Embed now so the first map build or search does not wait. A model
    # outage keeps the upload; the vectors are filled on the next search.
    embed_after_upload(db, embedder, user.id, doc.id)
    db.refresh(doc)
    return _doc_out(doc).model_copy(
        update={"ocr_units": parsed.ocr_units, "ocr_skipped": parsed.ocr_skipped}
    )


@router.delete("/documents/{document_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_document(document_id: int, user: CurrentUser, db: DbSession) -> Response:
    doc = _own_document(db, user.id, document_id)
    path = doc.storage_path
    db.delete(doc)
    db.commit()
    _delete_file(path)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# --- Passages --------------------------------------------------------------


@router.get("/courses/{course_id}/passages", response_model=list[PassageOut])
def list_passages(course_id: int, user: CurrentUser, db: DbSession) -> list[PassageOut]:
    _own_course(db, user.id, course_id)
    rows = db.scalars(
        select(Passage)
        .where(Passage.course_id == course_id, Passage.user_id == user.id)
        .order_by(Passage.document_id, Passage.ordinal)
    )
    return [_passage_out(p) for p in rows]


@router.get("/passages/{passage_id}", response_model=PassageOut)
def get_passage(passage_id: str, user: CurrentUser, db: DbSession) -> PassageOut:
    """`passage_id` is the cited form, e.g. "p42" (what a map node shows)."""
    raw = passage_id[1:] if passage_id.startswith("p") else ""
    if not raw.isdigit():
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Passage not found.")
    passage = db.scalar(
        select(Passage).where(Passage.id == int(raw), Passage.user_id == user.id)
    )
    if passage is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Passage not found.")
    return _passage_out(passage)


def course_passages(db: DbSession, user_id: int, course_id: int) -> dict[str, str]:
    """{passage_id: text} for one student's course, ready for the AI layer
    (build_concept_map / validate_compare). Scoped to the user."""
    rows = db.scalars(
        select(Passage)
        .where(Passage.course_id == course_id, Passage.user_id == user_id)
        .order_by(Passage.document_id, Passage.ordinal)
    )
    return {p.public_id: p.text for p in rows}
