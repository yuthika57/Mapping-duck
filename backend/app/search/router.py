"""GET /api/courses/{course_id}/search: rank a course's passages for a question.

Used for debugging retrieval, by the frontend, and as the backend of the
`search_passages` tool. Another user's course answers 404.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel
from sqlalchemy import select

from app.ai.embeddings import EmbeddingClient, get_embedding_client
from app.auth.deps import CurrentUser, DbSession
from app.models import Course
from app.search.service import DEFAULT_K, MAX_K, search_passages

router = APIRouter(prefix="/api", tags=["search"])

Embedder = Annotated[EmbeddingClient, Depends(get_embedding_client)]


class SearchHitOut(BaseModel):
    id: str  # "p42"
    document_id: int
    location: str
    text: str
    score: float


class SearchOut(BaseModel):
    mode: str  # "semantic" or "keyword" (the embedding model was unavailable)
    results: list[SearchHitOut]


@router.get("/courses/{course_id}/search", response_model=SearchOut)
def search_course(
    course_id: int,
    user: CurrentUser,
    db: DbSession,
    embedder: Embedder,
    q: Annotated[str, Query(min_length=1, max_length=500)],
    k: Annotated[int, Query(ge=1, le=MAX_K)] = DEFAULT_K,
) -> SearchOut:
    owned = db.scalar(select(Course.id).where(Course.id == course_id,
                                              Course.user_id == user.id))
    if owned is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Course not found.")
    result = search_passages(db, embedder, user.id, course_id, q, k)
    return SearchOut(
        mode=result.mode,
        results=[
            SearchHitOut(id=h.passage.public_id, document_id=h.passage.document_id,
                         location=h.passage.location, text=h.passage.text,
                         score=round(h.score, 4))
            for h in result.hits
        ],
    )
