"""Passage retrieval: embed passages, then rank them against a question.

    from app.search import retrieve_passages

    passages = retrieve_passages(db, embedder, user_id, course_id, "write-back caches")
    # {"p12": "...", "p40": "..."} ready for render_passages()

Every function takes the user's id and filters by it before ranking
(threat model: cross-user access through retrieval).

Vectors are stored as JSON on Passage.embedding and compared in Python.
A student's course is a few hundred passages, so this is fast enough and
needs no vector database (proposal: Tech stack).

If the embedding model is unavailable, uploads still succeed (vectors stay
empty and are filled on the next search) and search falls back to word
overlap, so the app degrades instead of failing.
"""

from __future__ import annotations

import logging
import math
import re
from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.ai.client import ModelError
from app.ai.embeddings import EmbeddingClient
from app.models import Passage

log = logging.getLogger(__name__)

DEFAULT_K = 8
MAX_K = 20

# Short or very common words carry no signal for the keyword fallback.
_STOP_WORDS = frozenset({
    "the", "and", "for", "are", "but", "not", "you", "all", "any", "can", "her", "was",
    "one", "our", "out", "has", "his", "how", "its", "who", "did", "get", "may", "him",
    "she", "use", "way", "what", "when", "with", "this", "that", "from", "they", "will",
    "have", "each", "which", "their", "there", "about", "would", "these", "other",
    "into", "more", "some", "than", "then", "them", "only", "also", "does",
})
_WORD = re.compile(r"[a-z0-9]+")


@dataclass
class Hit:
    passage: Passage
    score: float


@dataclass
class SearchResult:
    mode: str  # "semantic" (embeddings) or "keyword" (fallback)
    hits: list[Hit]


def _owned_passages(
    db: Session, user_id: int, course_id: int | None = None, document_id: int | None = None
) -> list[Passage]:
    query = select(Passage).where(Passage.user_id == user_id)
    if course_id is not None:
        query = query.where(Passage.course_id == course_id)
    if document_id is not None:
        query = query.where(Passage.document_id == document_id)
    return list(db.scalars(query.order_by(Passage.document_id, Passage.ordinal)))


def embed_missing(
    db: Session,
    embedder: EmbeddingClient,
    user_id: int,
    *,
    course_id: int | None = None,
    document_id: int | None = None,
    passages: list[Passage] | None = None,
) -> int:
    """Embed this user's passages that have no vector yet, and commit.
    Returns how many were embedded. Raises ModelError if the model fails
    (nothing is half-written: vectors are saved only after every batch)."""
    if passages is None:
        passages = _owned_passages(db, user_id, course_id, document_id)
    todo = [p for p in passages if not p.embedding]
    if not todo:
        return 0
    vectors = embedder.embed([p.text for p in todo], task="document")
    for passage, vector in zip(todo, vectors, strict=True):
        passage.embedding = vector
    db.commit()
    return len(todo)


def embed_after_upload(db: Session, embedder: EmbeddingClient, user_id: int,
                       document_id: int) -> bool:
    """Called right after an upload. Never raises: a model outage must not
    lose the upload. Returns True when every passage has a vector."""
    try:
        embed_missing(db, embedder, user_id, document_id=document_id)
        return True
    except ModelError:
        db.rollback()
        log.warning("embedding after upload failed (document %d); "
                    "will retry on the next search", document_id)
        return False


def cosine(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b, strict=True))
    norm = math.sqrt(sum(x * x for x in a)) * math.sqrt(sum(y * y for y in b))
    return dot / norm if norm else 0.0


def _words(text: str) -> set[str]:
    return {w for w in _WORD.findall(text.lower()) if len(w) > 2 and w not in _STOP_WORDS}


def _keyword_rank(passages: list[Passage], query: str, k: int) -> list[Hit]:
    """Fallback: share of the question's words that appear in the passage."""
    wanted = _words(query)
    if not wanted:
        return []
    hits = []
    for p in passages:
        overlap = len(wanted & _words(p.text))
        if overlap:
            hits.append(Hit(p, overlap / len(wanted)))
    hits.sort(key=lambda h: (-h.score, h.passage.document_id, h.passage.ordinal))
    return hits[:k]


def search_passages(
    db: Session,
    embedder: EmbeddingClient,
    user_id: int,
    course_id: int,
    query: str,
    k: int = DEFAULT_K,
) -> SearchResult:
    """The k passages of this user's course that best match `query`."""
    k = max(1, min(k, MAX_K))
    passages = _owned_passages(db, user_id, course_id)
    if not passages or not query.strip():
        return SearchResult("semantic", [])

    try:
        embed_missing(db, embedder, user_id, passages=passages)
        [query_vector] = embedder.embed([query], task="query")
    except ModelError:
        db.rollback()
        log.warning("embedding unavailable; keyword search for course %d", course_id)
        return SearchResult("keyword", _keyword_rank(passages, query, k))

    hits = []
    for p in passages:
        # A vector from another model (e.g. made with the mock in local dev)
        # has a different length; skip it rather than compare nonsense.
        if p.embedding and len(p.embedding) == len(query_vector):
            hits.append(Hit(p, cosine(query_vector, p.embedding)))
    hits.sort(key=lambda h: (-h.score, h.passage.document_id, h.passage.ordinal))
    return SearchResult("semantic", hits[:k])


def retrieve_passages(
    db: Session,
    embedder: EmbeddingClient,
    user_id: int,
    course_id: int,
    query: str,
    k: int = DEFAULT_K,
) -> dict[str, str]:
    """{passage_id: text} of the best k passages, for render_passages()
    in map building, compare and the search_passages tool."""
    result = search_passages(db, embedder, user_id, course_id, query, k)
    return {h.passage.public_id: h.passage.text for h in result.hits}
