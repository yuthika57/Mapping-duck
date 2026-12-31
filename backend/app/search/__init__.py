"""Retrieval over a student's own passages (embeddings + ranking)."""

from .service import (
    Hit,
    SearchResult,
    embed_after_upload,
    embed_missing,
    retrieve_passages,
    search_passages,
)

__all__ = [
    "Hit",
    "SearchResult",
    "embed_after_upload",
    "embed_missing",
    "retrieve_passages",
    "search_passages",
]
