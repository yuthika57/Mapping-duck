"""Failure paths that the other tests do not reach: the database helpers,
PDFs and decks the parser must refuse, the model client failing to start,
and file clean-up that must never crash a request."""

import io
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy.exc import OperationalError

from app import db as db_module
from app.main import app
from app.maps import router as maps_router
from app.uploads import parser
from app.uploads import router as uploads_router
from app.uploads.parser import ParseError, parse
from app.uploads.router import ocr_model
from tests.fixtures import make_pdf, make_pptx, make_scanned_pdf
from tests.test_uploads import new_course, sign_up, upload

TEXT = "Caches exploit temporal and spatial locality in programs."


@pytest.fixture
def uploads(tmp_path, monkeypatch):
    monkeypatch.setenv("UPLOAD_DIR", str(tmp_path))
    return tmp_path


# --- app/db.py ---------------------------------------------------------------------


@pytest.fixture
def fresh_db_module(monkeypatch):
    """Start db.py with no engine, and put the old one back afterwards."""
    monkeypatch.setattr(db_module, "_engine", None)
    monkeypatch.setattr(db_module, "_session_factory", None)
    return db_module


def test_get_engine_needs_a_database_url(fresh_db_module, monkeypatch):
    monkeypatch.delenv("DATABASE_URL", raising=False)
    with pytest.raises(RuntimeError, match="DATABASE_URL"):
        fresh_db_module.get_engine()


def test_get_engine_is_created_once_and_reused(fresh_db_module, monkeypatch, tmp_path):
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{tmp_path / 'a.db'}")
    first = fresh_db_module.get_engine()
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{tmp_path / 'b.db'}")
    assert fresh_db_module.get_engine() is first
    first.dispose()


def test_get_session_yields_a_session_and_closes_it(
    fresh_db_module, monkeypatch, tmp_path
):
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{tmp_path / 's.db'}")
    closed = []
    gen = fresh_db_module.get_session()
    session = next(gen)
    monkeypatch.setattr(session, "close", lambda: closed.append(True))
    with pytest.raises(StopIteration):
        next(gen)
    assert closed == [True]
    fresh_db_module.get_engine().dispose()


def test_get_session_closes_even_when_the_request_fails(
    fresh_db_module, monkeypatch, tmp_path
):
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{tmp_path / 'f.db'}")
    closed = []
    gen = fresh_db_module.get_session()
    session = next(gen)
    monkeypatch.setattr(session, "close", lambda: closed.append(True))
    with pytest.raises(ValueError):
        gen.throw(ValueError("the endpoint failed"))
    assert closed == [True]
    fresh_db_module.get_engine().dispose()


def test_database_is_up_with_a_working_database(fresh_db_module, monkeypatch, tmp_path):
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{tmp_path / 'up.db'}")
    assert fresh_db_module.database_is_up() is True
    fresh_db_module.get_engine().dispose()


def test_database_is_up_is_false_when_the_database_errors(fresh_db_module, monkeypatch):
    class BrokenEngine:
        def connect(self):
            raise OperationalError("SELECT 1", {}, Exception("MySQL is down"))

    monkeypatch.setattr(fresh_db_module, "_engine", BrokenEngine())
    assert fresh_db_module.database_is_up() is False


def test_health_endpoint_reports_a_broken_database(monkeypatch):
    from fastapi.testclient import TestClient

    from app import main

    monkeypatch.setattr(main, "database_is_up", lambda: False)
    r = TestClient(app).get("/api/health")
    assert r.status_code == 200 and r.json()["database"] == "unavailable"


# --- PDFs the parser refuses --------------------------------------------------------


def test_a_file_that_does_not_start_like_a_pdf_is_refused():
    with pytest.raises(ParseError, match="not a valid PDF"):
        parse(b"Hello, this is plain text pretending to be a PDF.", "pdf")


def test_a_damaged_pdf_is_refused_with_a_safe_message():
    with pytest.raises(ParseError) as err:
        parse(b"%PDF-1.4\n%garbage that is not a real PDF body\n%%EOF", "pdf")
    assert str(err.value) == "We could not read this PDF. It may be damaged."
    assert "garbage" not in str(err.value)


def test_a_password_protected_pdf_is_refused():
    from pypdf import PdfReader, PdfWriter

    writer = PdfWriter()
    for page in PdfReader(io.BytesIO(make_pdf([TEXT]))).pages:
        writer.add_page(page)
    writer.encrypt("secret-password")
    buf = io.BytesIO()
    writer.write(buf)
    with pytest.raises(ParseError, match="password-protected"):
        parse(buf.getvalue(), "pdf")


def test_a_pdf_with_too_many_pages_is_refused(monkeypatch):
    monkeypatch.setattr(parser, "MAX_UNITS", 2)
    with pytest.raises(ParseError, match="more than 2 pages"):
        parse(make_pdf([TEXT, TEXT, TEXT]), "pdf")


def test_a_pdf_at_the_page_limit_is_fine(monkeypatch):
    monkeypatch.setattr(parser, "MAX_UNITS", 3)
    assert parse(make_pdf([TEXT, TEXT, TEXT]), "pdf").unit_count == 3


def test_a_deck_with_too_many_slides_is_refused(monkeypatch):
    monkeypatch.setattr(parser, "MAX_UNITS", 1)
    deck = make_pptx([("One", TEXT, None), ("Two", TEXT, None)])
    with pytest.raises(ParseError, match="more than 1 slides"):
        parse(deck, "pptx")


def test_pdf_page_with_unreadable_images_counts_as_text_only(monkeypatch):
    class Page:
        @property
        def images(self):
            raise ValueError("broken image dictionary")

    assert parser._pdf_page_images(Page()) == []


def test_pdf_page_skips_a_broken_picture_but_keeps_the_others(monkeypatch):
    from PIL import Image

    good = Image.new("RGB", (200, 200), "white")

    class Broken:
        @property
        def image(self):
            raise OSError("unsupported codec")

    class Good:
        image = good

    page = SimpleNamespace(images=[Broken(), Good(), Broken()])
    out = parser._pdf_page_images(page)
    assert len(out) == 1 and out[0][:2] == b"\xff\xd8"


def test_pdf_page_takes_at_most_the_picture_limit(monkeypatch):
    from PIL import Image

    class Good:
        image = Image.new("RGB", (200, 200), "white")

    page = SimpleNamespace(
        images=[Good() for _ in range(parser.MAX_IMAGES_PER_UNIT + 3)]
    )
    assert len(parser._pdf_page_images(page)) == parser.MAX_IMAGES_PER_UNIT


# --- The model client failing to start ---------------------------------------------------


def test_map_model_client_failure_is_a_503(monkeypatch):
    def no_credentials():
        raise RuntimeError("no Google Cloud project")

    monkeypatch.setattr(maps_router, "get_model_client", no_credentials)
    with pytest.raises(HTTPException) as err:
        maps_router.model_client()
    assert err.value.status_code == 503
    assert "Google" not in err.value.detail


def test_map_model_client_is_returned_when_it_starts(monkeypatch):
    sentinel = object()
    monkeypatch.setattr(maps_router, "get_model_client", lambda: sentinel)
    assert maps_router.model_client() is sentinel


def test_scanned_upload_when_the_model_cannot_start_is_a_503_and_stores_nothing(
    client, uploads
):
    def factory():
        raise RuntimeError("no Google Cloud project")

    app.dependency_overrides[ocr_model] = lambda: factory
    sign_up(client, "ana@example.edu")
    cid = new_course(client)
    r = upload(client, cid, "scan.pdf", make_scanned_pdf(1))
    assert r.status_code == 503
    assert "Google" not in r.text
    assert list(Path(uploads).rglob("*.pdf")) == []
    assert client.get(f"/api/courses/{cid}/documents").json() == []


def test_text_upload_never_starts_the_model(client, uploads):
    started = []
    app.dependency_overrides[ocr_model] = lambda: lambda: started.append(True)
    sign_up(client, "ana@example.edu")
    cid = new_course(client)
    assert upload(client, cid, "notes.txt", TEXT.encode()).status_code == 201
    assert started == []


# --- File clean-up ------------------------------------------------------------------------


def test_delete_file_ignores_errors(monkeypatch, tmp_path):
    def refuse(self, missing_ok=False):
        raise PermissionError("read-only disk")

    monkeypatch.setattr(Path, "unlink", refuse)
    uploads_router._delete_file(str(tmp_path / "x.txt"))  # does not raise


def test_delete_file_removes_the_file(tmp_path):
    f = tmp_path / "x.txt"
    f.write_text("hello")
    uploads_router._delete_file(str(f))
    assert not f.exists()


def test_delete_file_on_a_missing_file_is_fine(tmp_path):
    uploads_router._delete_file(str(tmp_path / "never-existed.txt"))


def test_deleting_a_course_survives_a_file_that_cannot_be_removed(
    client, uploads, monkeypatch
):
    sign_up(client, "ana@example.edu")
    cid = new_course(client)
    assert upload(client, cid, "notes.txt", TEXT.encode()).status_code == 201

    def refuse(self, missing_ok=False):
        raise PermissionError("read-only disk")

    monkeypatch.setattr(Path, "unlink", refuse)
    assert client.delete(f"/api/courses/{cid}").status_code == 204
    assert client.get(f"/api/courses/{cid}").status_code == 404


def test_a_failed_save_removes_the_stored_file(client, uploads, monkeypatch):
    sign_up(client, "ana@example.edu")
    cid = new_course(client)
    from sqlalchemy.orm import Session

    real_commit = Session.commit

    def failing_commit(self):
        if any(type(o).__name__ == "Document" for o in self.new):
            raise RuntimeError("database went away")
        return real_commit(self)

    monkeypatch.setattr(Session, "commit", failing_commit)
    with pytest.raises(RuntimeError):
        upload(client, cid, "notes.txt", TEXT.encode())
    assert list(Path(uploads).rglob("*.txt")) == []
