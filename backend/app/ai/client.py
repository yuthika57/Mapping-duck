"""Shared model client. Every model call in the backend goes through here.

    from app.ai import get_model_client, ConceptMap

    client = get_model_client()          # create once at app startup
    concept_map = client.generate_json(
        schema=ConceptMap,
        system_instruction="...",
        contents=["...prompt...", render_passages(passages)],
    )

What this gives every feature for free:
- JSON output that is parsed into the Pydantic `schema` (or an error).
- A timeout and exactly one retry (proposal: "timeout and one retry").
- Two error types the API layer can turn into a friendly message:
  ModelUnavailableError (could not reach the model) and ModelOutputError
  (the model replied with something unusable).
- A mock (MODEL_PROVIDER=mock) so tests and CI need no credentials.

Credentials: none in code or env. On the VM, the service account is used
through Application Default Credentials. Locally, run
`gcloud auth application-default login` once.

Environment variables (all optional except the project for real calls):
    MODEL_PROVIDER         gemini (default) or mock
    GOOGLE_CLOUD_PROJECT   GCP project billed for Vertex AI
    GOOGLE_CLOUD_LOCATION  default "global"
    GEMINI_MODEL           default "gemini-3.5-flash"
    MODEL_TIMEOUT_SECONDS  default 30 (override per call with timeout_seconds=)
    MODEL_TEMPERATURE      default 0.2
"""

from __future__ import annotations

import logging
import os
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Any, Protocol, TypeVar

import httpx2
from google import genai
from google.genai import errors as genai_errors
from google.genai import types
from pydantic import BaseModel, ValidationError

log = logging.getLogger(__name__)

T = TypeVar("T", bound=BaseModel)

# Text, or a list of text and parts (for example an image:
# types.Part.from_bytes(data=..., mime_type="image/png")).
Contents = str | Sequence[str | types.Part]


# --- Errors ----------------------------------------------------------------


class ModelError(Exception):
    """Base class. Catch this in the API layer to handle every model failure."""


class ModelUnavailableError(ModelError):
    """The model could not be reached after the retry (timeout, 5xx, 429, network)."""


class ModelOutputError(ModelError):
    """The model replied, but not with JSON that fits the schema (after the retry)."""


# --- Settings --------------------------------------------------------------


@dataclass(frozen=True)
class ModelSettings:
    provider: str = "gemini"  # "gemini" or "mock"
    project: str | None = None  # None: taken from the environment by the SDK
    # gemini-2.5-flash returns 404 for new use (checked 2026-11-22), and the
    # 3.x models answer only through the "global" endpoint.
    location: str = "global"
    model: str = "gemini-3.5-flash"
    timeout_seconds: float = 30.0
    temperature: float = 0.2

    @classmethod
    def from_env(cls) -> ModelSettings:
        return cls(
            provider=os.getenv("MODEL_PROVIDER", cls.provider).strip().lower(),
            project=os.getenv("GOOGLE_CLOUD_PROJECT") or None,
            # `or`: an empty value in .env (GEMINI_MODEL=) means "use the default".
            location=os.getenv("GOOGLE_CLOUD_LOCATION") or cls.location,
            model=os.getenv("GEMINI_MODEL") or cls.model,
            timeout_seconds=float(os.getenv("MODEL_TIMEOUT_SECONDS", cls.timeout_seconds)),
            temperature=float(os.getenv("MODEL_TEMPERATURE", cls.temperature)),
        )


# --- Interface -------------------------------------------------------------


class ModelClient(Protocol):
    def generate_json(
        self,
        *,
        schema: type[T],
        contents: Contents,
        system_instruction: str | None = None,
        timeout_seconds: float | None = None,
    ) -> T: ...


# --- Gemini on Vertex AI ---------------------------------------------------

_RETRYABLE_CLIENT_CODES = {408, 429}


def _is_retryable(exc: Exception) -> bool:
    if isinstance(exc, genai_errors.ServerError):
        return True
    if isinstance(exc, genai_errors.ClientError):
        return exc.code in _RETRYABLE_CLIENT_CODES
    return isinstance(exc, httpx2.TransportError)  # timeouts, connection errors


def _http_options(timeout_seconds: float) -> types.HttpOptions:
    return types.HttpOptions(
        timeout=int(timeout_seconds * 1000),
        # We do our own single retry, so the SDK must make one attempt only.
        # Set on per-call options too, so they never depend on how the SDK
        # merges them with the client's (its default is 5 attempts).
        retry_options=types.HttpRetryOptions(attempts=1),
    )


class GeminiClient:
    MAX_ATTEMPTS = 2  # the first call plus one retry
    RETRY_DELAY_SECONDS = 1.0

    def __init__(
        self,
        settings: ModelSettings,
        genai_client: Any | None = None,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.settings = settings
        self._sleep = sleep
        self._client = genai_client or genai.Client(
            vertexai=True,
            project=settings.project,
            location=settings.location,
            http_options=_http_options(settings.timeout_seconds),
        )

    def generate_json(
        self,
        *,
        schema: type[T],
        contents: Contents,
        system_instruction: str | None = None,
        timeout_seconds: float | None = None,
    ) -> T:
        """`timeout_seconds` overrides the default for this call (per attempt).
        Map building over a whole lecture may need longer than a compare."""
        config = types.GenerateContentConfig(
            system_instruction=system_instruction,
            temperature=self.settings.temperature,
            response_mime_type="application/json",
            response_schema=schema,
            http_options=(
                _http_options(timeout_seconds) if timeout_seconds is not None else None
            ),
        )
        contents = [contents] if isinstance(contents, str) else list(contents)
        last_error: ModelError | None = None

        for attempt in range(1, self.MAX_ATTEMPTS + 1):
            if attempt > 1:
                self._sleep(self.RETRY_DELAY_SECONDS)
            started = time.monotonic()
            try:
                response = self._client.models.generate_content(
                    model=self.settings.model, contents=contents, config=config
                )
            except Exception as exc:
                if not _is_retryable(exc):
                    # A bad request or a permission problem: retrying will not help.
                    # The message may reach users, so keep the SDK's details
                    # (URLs, project ids) in the log and __cause__ only.
                    log.error(
                        "model call failed, not retryable (schema=%s): %s",
                        schema.__name__, exc,
                    )
                    raise ModelError("The model request failed.") from exc
                log.warning(
                    "model call failed (attempt %d/%d, schema=%s): %s",
                    attempt, self.MAX_ATTEMPTS, schema.__name__, exc,
                )
                last_error = ModelUnavailableError("Could not reach the model.")
                last_error.__cause__ = exc
                continue

            self._log_usage(response, schema, started)
            try:
                return schema.model_validate_json(response.text or "")
            except ValidationError as exc:
                # Never log the reply itself: it can contain student content.
                log.warning(
                    "model output invalid (attempt %d/%d, schema=%s): %d errors",
                    attempt, self.MAX_ATTEMPTS, schema.__name__, exc.error_count(),
                )
                last_error = ModelOutputError("The model returned unusable output.")
                last_error.__cause__ = exc

        assert last_error is not None
        raise last_error

    def _log_usage(self, response: Any, schema: type[BaseModel], started: float) -> None:
        usage = getattr(response, "usage_metadata", None)
        log.info(
            "model call ok: schema=%s model=%s latency_ms=%d tokens_in=%s tokens_out=%s",
            schema.__name__,
            self.settings.model,
            (time.monotonic() - started) * 1000,
            getattr(usage, "prompt_token_count", None),
            getattr(usage, "candidates_token_count", None),
        )


# --- Mock for tests and CI -------------------------------------------------


@dataclass
class MockCall:
    schema: type[BaseModel]
    contents: Contents
    system_instruction: str | None


@dataclass
class MockModelClient:
    """Returns queued responses in order, and records every call.

    A response can be a dict, a JSON string, a Pydantic model, or an
    exception to raise. With an empty queue it returns `schema()`, an empty
    but valid result (all list fields default to []).
    """

    responses: list[Any] = field(default_factory=list)
    calls: list[MockCall] = field(default_factory=list)

    def generate_json(
        self,
        *,
        schema: type[T],
        contents: Contents,
        system_instruction: str | None = None,
        timeout_seconds: float | None = None,
    ) -> T:
        self.calls.append(MockCall(schema, contents, system_instruction))
        if not self.responses:
            return schema()
        response = self.responses.pop(0)
        if isinstance(response, Exception):
            raise response
        try:
            if isinstance(response, str):
                return schema.model_validate_json(response)
            if isinstance(response, BaseModel):
                response = response.model_dump()
            return schema.model_validate(response)
        except ValidationError as exc:
            raise ModelOutputError("The model returned unusable output.") from exc


# --- Factory ---------------------------------------------------------------


def get_model_client(settings: ModelSettings | None = None) -> ModelClient:
    """Build the client chosen by MODEL_PROVIDER ("gemini" by default, or "mock")."""
    settings = settings or ModelSettings.from_env()
    if settings.provider == "mock":
        return MockModelClient()
    if settings.provider == "gemini":
        return GeminiClient(settings)
    raise ValueError(f"Unknown MODEL_PROVIDER: {settings.provider!r}")
