"""Health endpoint tests. They need no database: database_is_up is patched."""

from fastapi.testclient import TestClient

from app import main

client = TestClient(main.app)


def test_health_reports_database_ok(monkeypatch):
    monkeypatch.setattr(main, "database_is_up", lambda: True)
    response = client.get("/api/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok", "database": "ok"}


def test_health_reports_database_unavailable(monkeypatch):
    monkeypatch.setattr(main, "database_is_up", lambda: False)
    response = client.get("/api/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok", "database": "unavailable"}


def test_database_is_up_without_url_is_false(monkeypatch):
    from app import db

    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.setattr(db, "_engine", None)
    assert db.database_is_up() is False
