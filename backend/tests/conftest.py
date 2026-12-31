"""Shared fixtures: an in-memory SQLite database instead of MySQL."""

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app.models  # registers every table on Base.metadata
from app.ai.embeddings import MockEmbeddingClient, get_embedding_client
from app.auth.ratelimit import login_limiter, model_quota
from app.db import Base, get_session
from app.main import app


@pytest.fixture
def db_factory():
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    Base.metadata.create_all(engine)
    yield sessionmaker(bind=engine)
    engine.dispose()


@pytest.fixture
def embedder():
    """Offline embeddings (hashed bag of words). Set .fail_with to simulate an outage."""
    return MockEmbeddingClient()


@pytest.fixture
def client(db_factory, embedder, monkeypatch):
    # TestClient talks plain http, so the cookie must not be HTTPS-only here.
    monkeypatch.setenv("COOKIE_SECURE", "false")

    def _session():
        db = db_factory()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[get_session] = _session
    app.dependency_overrides[get_embedding_client] = lambda: embedder
    login_limiter._failures.clear()
    model_quota.reset()
    with TestClient(app) as c:
        yield c
    app.dependency_overrides.clear()
