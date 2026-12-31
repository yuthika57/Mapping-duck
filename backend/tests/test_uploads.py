"""Courses, uploads and passages through the API, including owner checks."""

from pathlib import Path

import pytest

from app.ai import MockModelClient, ModelUnavailableError
from app.auth.ratelimit import model_quota
from app.main import app
from app.uploads.router import ocr_model
from tests.fixtures import make_docx, make_pdf, make_pptx, make_scanned_pdf

PASSWORD = "correct horse battery"


@pytest.fixture
def uploads(tmp_path, monkeypatch):
    monkeypatch.setenv("UPLOAD_DIR", str(tmp_path))
    return tmp_path


def sign_up(client, email):
    client.cookies.clear()
    r = client.post("/api/auth/register", json={"email": email, "password": PASSWORD})
    assert r.status_code == 201


def new_course(client, name="Intro to Systems"):
    r = client.post("/api/courses", json={"name": name})
    assert r.status_code == 201
    return r.json()["id"]


def upload(client, course_id, filename, data, kind=None):
    form = {"kind": kind} if kind else {}
    return client.post(
        f"/api/courses/{course_id}/documents", files={"file": (filename, data)}, data=form
    )


def test_upload_pdf_creates_cited_passages(client, uploads):
    sign_up(client, "ana@example.edu")
    cid = new_course(client)
    r = upload(client, cid, "week5-slides.pdf",
               make_pdf(["Caches exploit locality.", "Write-through writes memory now."]))
    assert r.status_code == 201, r.text
    doc = r.json()
    assert doc["unit_count"] == 2 and doc["passage_count"] == 2 and doc["kind"] == "notes"

    passages = client.get(f"/api/courses/{cid}/passages").json()
    assert [p["location"] for p in passages] == ["week5-slides.pdf, page 1",
                                                 "week5-slides.pdf, page 2"]
    assert passages[0]["id"].startswith("p")
    one = client.get(f"/api/passages/{passages[1]['id']}").json()
    assert "Write-through" in one["text"]
    assert len(list(Path(uploads).rglob("*.pdf"))) == 1


def test_pptx_defaults_to_slides_and_kind_can_be_set(client, uploads):
    sign_up(client, "ana@example.edu")
    cid = new_course(client)
    r = upload(client, cid, "lec.pptx", make_pptx([("Cache basics", "A hit finds the data in the cache", None)]))
    assert r.status_code == 201 and r.json()["kind"] == "slides"
    r = upload(client, cid, "syllabus.md", b"Week 1: caching and locality basics", "syllabus")
    assert r.json()["kind"] == "syllabus"
    passages = client.get(f"/api/courses/{cid}/passages").json()
    assert passages[0]["location"] == "lec.pptx, slide 1"
    assert passages[1]["location"] == "syllabus.md"


def test_rejects_bad_type_bad_kind_and_unreadable_files(client, uploads):
    sign_up(client, "ana@example.edu")
    cid = new_course(client)
    assert upload(client, cid, "virus.exe", b"MZ....").status_code == 415
    assert upload(client, cid, "a.txt", b"some text here, long enough", "homework").status_code == 422
    r = upload(client, cid, "fake.pdf", b"<script>alert(1)</script>")
    assert r.status_code == 422 and "<script>" not in r.text
    assert list(Path(uploads).rglob("*")) == []  # nothing stored for rejected files


def test_file_name_cannot_escape_the_upload_folder(client, uploads):
    sign_up(client, "ana@example.edu")
    cid = new_course(client)
    r = upload(client, cid, "../../etc/notes.txt", b"plain notes about caching and locality")
    assert r.status_code == 201
    assert r.json()["filename"] == "notes.txt"
    stored = list(Path(uploads).rglob("*.txt"))
    assert len(stored) == 1 and stored[0].is_relative_to(uploads)


def test_other_users_cannot_see_or_touch_my_course(client, uploads):
    sign_up(client, "ana@example.edu")
    cid = new_course(client)
    doc_id = upload(client, cid, "n.txt", b"Ana's private notes on caching").json()["id"]
    pid = client.get(f"/api/courses/{cid}/passages").json()[0]["id"]

    sign_up(client, "bob@example.edu")
    assert client.get("/api/courses").json() == []
    assert client.get(f"/api/courses/{cid}").status_code == 404
    assert client.get(f"/api/courses/{cid}/documents").status_code == 404
    assert client.get(f"/api/courses/{cid}/passages").status_code == 404
    assert client.get(f"/api/passages/{pid}").status_code == 404
    assert upload(client, cid, "x.txt", b"bob tries to add a file here").status_code == 404
    assert client.delete(f"/api/documents/{doc_id}").status_code == 404
    assert client.delete(f"/api/courses/{cid}").status_code == 404


def test_endpoints_need_sign_in(client, uploads):
    client.cookies.clear()
    assert client.get("/api/courses").status_code == 401
    assert client.post("/api/courses", json={"name": "x"}).status_code == 401


def test_delete_course_removes_documents_passages_and_files(client, uploads):
    sign_up(client, "ana@example.edu")
    cid = new_course(client)
    upload(client, cid, "a.txt", b"first file about caches and memory")
    doc = upload(client, cid, "b.txt", b"second file about write-back policy").json()

    assert client.delete(f"/api/documents/{doc['id']}").status_code == 204
    assert len(client.get(f"/api/courses/{cid}/passages").json()) == 1
    assert len(list(Path(uploads).rglob("*.txt"))) == 1

    assert client.delete(f"/api/courses/{cid}").status_code == 204
    assert client.get(f"/api/courses/{cid}").status_code == 404
    assert list(Path(uploads).rglob("*.txt")) == []


def test_course_passages_helper_is_scoped(client, uploads, db_factory):
    from app.uploads.router import course_passages

    sign_up(client, "ana@example.edu")
    cid = new_course(client)
    upload(client, cid, "a.txt", b"notes that belong to ana only")
    db = db_factory()
    assert list(course_passages(db, 1, cid).values()) == ["notes that belong to ana only"]
    assert course_passages(db, 2, cid) == {}


# --- Word files and scanned pages ------------------------------------------


@pytest.fixture
def ocr(client):
    """The mock model that reads scanned pages. Queue replies on .responses."""
    mock = MockModelClient()
    app.dependency_overrides[ocr_model] = lambda: (lambda: mock)
    return mock


def test_upload_docx_is_cited_by_file_name_and_heading(client, uploads):
    sign_up(client, "ana@example.edu")
    cid = new_course(client)
    data = make_docx([("h1", "Caching"), ("p", "Caches exploit temporal locality.")])
    r = upload(client, cid, "essay.docx", data)
    assert r.status_code == 201, r.text
    assert r.json()["file_type"] == "docx" and r.json()["kind"] == "notes"
    passages = client.get(f"/api/courses/{cid}/passages").json()
    assert passages[0]["location"] == "essay.docx, Caching"
    assert "temporal locality" in passages[0]["text"]


def test_upload_docx_pages_without_headings_are_numbered_passages(client, uploads):
    sign_up(client, "ana@example.edu")
    cid = new_course(client)
    data = make_docx([("p", "Page one says caches exploit locality."), ("break", ""),
                      ("p", "Page two says LRU evicts the oldest use."), ("break", ""),
                      ("p", "Page three says a model proposes tool calls.")])
    assert upload(client, cid, "qa.docx", data).status_code == 201
    passages = client.get(f"/api/courses/{cid}/passages").json()
    # One passage per explicit page, numbered, never a made-up page number.
    assert [p["location"] for p in passages] == [
        "qa.docx, passage 1", "qa.docx, passage 2", "qa.docx, passage 3",
    ]
    assert "tool calls" in passages[2]["text"]
    assert all(p["unit"] is None for p in passages)


def test_text_uploads_never_build_the_model(client, uploads):
    def no_model():
        raise AssertionError("the model must not be built for a file with text")

    app.dependency_overrides[ocr_model] = lambda: no_model
    sign_up(client, "ana@example.edu")
    cid = new_course(client)
    assert upload(client, cid, "a.pdf", make_pdf(["Caches exploit locality."])).status_code == 201


def test_scanned_pdf_is_read_by_the_model_and_cited_by_page(client, uploads, ocr):
    ocr.responses = [{"items": [
        {"item": 1, "text": "THE JUNIOR LADDER\nThree titles in three seasons"},
        {"item": 2, "text": "How McLaren signed him"},
    ]}]
    sign_up(client, "ana@example.edu")
    cid = new_course(client)
    r = upload(client, cid, "deck.pdf", make_scanned_pdf(2))
    assert r.status_code == 201, r.text
    assert r.json()["ocr_units"] == 2 and r.json()["unit_count"] == 2
    passages = client.get(f"/api/courses/{cid}/passages").json()
    assert [p["location"] for p in passages] == ["deck.pdf, page 1", "deck.pdf, page 2"]
    assert "Three titles" in passages[0]["text"]
    assert len(ocr.calls) == 1
    assert sum(c for _, c in model_quota._spent[1]) == 1  # one batch, one unit


def test_model_outage_on_a_scan_stores_nothing(client, uploads, ocr):
    ocr.responses = [ModelUnavailableError("down")]
    sign_up(client, "ana@example.edu")
    cid = new_course(client)
    r = upload(client, cid, "deck.pdf", make_scanned_pdf(1))
    assert r.status_code == 503 and "text-based copy" in r.json()["detail"]
    assert list(Path(uploads).rglob("*.pdf")) == []


def test_scan_with_no_readable_text_is_rejected(client, uploads, ocr):
    sign_up(client, "ana@example.edu")
    cid = new_course(client)
    r = upload(client, cid, "blank.pdf", make_scanned_pdf(1))  # mock reads nothing
    assert r.status_code == 422 and "even in its pictures" in r.json()["detail"]


def test_scans_spend_the_model_budget(client, uploads, ocr, monkeypatch):
    monkeypatch.setattr(model_quota, "units", 0)
    sign_up(client, "ana@example.edu")
    cid = new_course(client)
    r = upload(client, cid, "deck.pdf", make_scanned_pdf(1))
    assert r.status_code == 429 and ocr.calls == []
