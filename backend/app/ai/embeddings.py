"""Text embeddings for retrieval (proposal: RAG over the student's uploads).

    from app.ai.embeddings import get_embedding_client

    client = get_embedding_client()
    vectors = client.embed(["passage one", "passage two"], task="document")
    [query_vector] = client.embed(["what is osmosis?"], task="query")

Same error contract as the chat client in client.py: ModelUnavailableError
(could not reach the model after one retry) or ModelError (a request that
retrying will not fix). Messages are fixed text; SDK details go to the log.

Kept in its own module so client.py (the JSON client) stays unchanged.

Environment variables (all optional):
    MODEL_PROVIDER       gemini (default) or mock, shared with client.py
    GOOGLE_CLOUD_PROJECT GCP project billed for Vertex AI
    EMBEDDING_MODEL      default "text-embedding-005"
    EMBEDDING_LOCATION   default "us-central1" (embedding models are regional;
                         the Gemini 3.x chat models use "global")
"""

from __future__ import annotations

import hashlib
import logging
import math
import os
import re
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from functools import lru_cache
from typing import Any, Literal, Protocol

from google import genai
from google.genai import types

from .client import ModelError, ModelUnavailableError, _http_options, _is_retryable

log = logging.getLogger(__name__)

Task = Literal["document", "query"]

# Vertex AI task types: documents and queries are embedded differently,
# which improves retrieval quality.
_TASK_TYPES = {"document": "RETRIEVAL_DOCUMENT", "query": "RETRIEVAL_QUERY"}


@dataclass(frozen=True)
class EmbeddingSettings:
    provider: str = "gemini"
    project: str | None = None
    location: str = "us-central1"
    model: str = "text-embedding-005"
    timeout_seconds: float = 30.0
    # Texts per request. A passage is at most 1500 characters (~400 tokens),
    # so 20 stays well under the per-request token limit.
    batch_size: int = 20

    @classmethod
    def from_env(cls) -> EmbeddingSettings:
        return cls(
            provider=os.getenv("MODEL_PROVIDER", cls.provider).strip().lower(),
            project=os.getenv("GOOGLE_CLOUD_PROJECT") or None,
            location=os.getenv("EMBEDDING_LOCATION") or cls.location,
            model=os.getenv("EMBEDDING_MODEL") or cls.model,
            timeout_seconds=float(os.getenv("MODEL_TIMEOUT_SECONDS", cls.timeout_seconds)),
        )


class EmbeddingClient(Protocol):
    model_name: str

    def embed(self, texts: Sequence[str], task: Task) -> list[list[float]]:
        """One vector per text, in the same order."""
        ...


# --- Vertex AI -------------------------------------------------------------


class GeminiEmbeddingClient:
    MAX_ATTEMPTS = 2  # the first call plus one retry
    RETRY_DELAY_SECONDS = 1.0

    def __init__(
        self,
        settings: EmbeddingSettings,
        genai_client: Any | None = None,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.settings = settings
        self.model_name = settings.model
        self._sleep = sleep
        self._client = genai_client or genai.Client(
            vertexai=True,
            project=settings.project,
            location=settings.location,
            http_options=_http_options(settings.timeout_seconds),
        )

    def embed(self, texts: Sequence[str], task: Task) -> list[list[float]]:
        vectors: list[list[float]] = []
        size = self.settings.batch_size
        for start in range(0, len(texts), size):
            vectors.extend(self._embed_batch(list(texts[start:start + size]), task))
        return vectors

    def _embed_batch(self, texts: list[str], task: Task) -> list[list[float]]:
        config = types.EmbedContentConfig(task_type=_TASK_TYPES[task])
        last_error: ModelError | None = None
        for attempt in range(1, self.MAX_ATTEMPTS + 1):
            if attempt > 1:
                self._sleep(self.RETRY_DELAY_SECONDS)
            started = time.monotonic()
            try:
                response = self._client.models.embed_content(
                    model=self.settings.model, contents=texts, config=config
                )
            except Exception as exc:
                if not _is_retryable(exc):
                    log.error("embedding call failed, not retryable: %s", exc)
                    raise ModelError("The embedding request failed.") from exc
                log.warning(
                    "embedding call failed (attempt %d/%d): %s",
                    attempt, self.MAX_ATTEMPTS, exc,
                )
                last_error = ModelUnavailableError("Could not reach the embedding model.")
                last_error.__cause__ = exc
                continue

            vectors = [list(e.values or []) for e in (response.embeddings or [])]
            if len(vectors) != len(texts) or any(not v for v in vectors):
                log.error("embedding reply had %d vectors for %d texts",
                          len(vectors), len(texts))
                raise ModelError("The embedding request failed.")
            log.info("embedding call ok: model=%s texts=%d latency_ms=%d",
                     self.settings.model, len(texts),
                     (time.monotonic() - started) * 1000)
            return vectors

        assert last_error is not None
        raise last_error


# --- Mock for tests, CI and local runs without credentials ------------------

_WORD = re.compile(r"[a-z0-9]+")


def hashed_bag_of_words(text: str, dims: int = 256) -> list[float]:
    """A deterministic unit vector: each word adds 1 to a hashed slot.
    Texts that share words get a higher cosine similarity, so retrieval
    tests behave like the real thing without any network call."""
    vector = [0.0] * dims
    for word in _WORD.findall(text.lower()):
        slot = int.from_bytes(hashlib.sha256(word.encode()).digest()[:4], "big") % dims
        vector[slot] += 1.0
    norm = math.sqrt(sum(x * x for x in vector))
    return [x / norm for x in vector] if norm else vector


@dataclass
class MockEmbeddingClient:
    """Hashed bag-of-words vectors. Set `fail_with` to an exception to
    simulate an outage; `calls` records the texts of every call."""

    model_name: str = "mock-bow-256"
    fail_with: Exception | None = None
    calls: list[list[str]] = field(default_factory=list)

    def embed(self, texts: Sequence[str], task: Task) -> list[list[float]]:
        self.calls.append(list(texts))
        if self.fail_with is not None:
            raise self.fail_with
        return [hashed_bag_of_words(t) for t in texts]


# --- Factory ---------------------------------------------------------------


@lru_cache(maxsize=1)
def get_embedding_client() -> EmbeddingClient:
    """One shared client per process. Also a FastAPI dependency, so tests
    override it with app.dependency_overrides."""
    settings = EmbeddingSettings.from_env()
    if settings.provider == "mock":
        return MockEmbeddingClient()
    if settings.provider == "gemini":
        return GeminiEmbeddingClient(settings)
    raise ValueError(f"Unknown MODEL_PROVIDER: {settings.provider!r}")
