"""Edge cases for courses, uploads and passages: limits, names and owner checks."""

from pathlib import Path

import pytest

from app.uploads import router as uploads_router
from app.uploads.router import _display_name, _unit_label
from tests.fixtures import make_pdf

PASSWORD = "correct horse battery"
TEXT = b"Caches exploit temporal and spatial locality."


@pytest.fixture
def uploads(tmp_path, monkeypatch):
    monkeypatch.setenv("UPLOAD_DIR", str(tmp_path))
    return tmp_path


def sign_up(client, email="ana@example.edu", role=None):
    client.cookies.clear()
    body = {"email": email, "password": PASSWORD}
    if role:
        body["role"] = role
    r = client.post("/api/auth/register", json=body)
    assert r.status_code == 201


def new_course(client, name="Intro to Systems"):
    r = client.post("/api/courses", json={"name": name})
    assert r.status_code == 201, r.text
    return r.json()["id"]


def upload(client, course_id, filename, data, kind=None):
    form = {"kind": kind} if kind else {}
    return client.post(
        f"/api/courses/{course_id}/documents", files={"file": (filename, data)}, data=form
    )


# --- File names --------------------------------------------------------------


@pytest.mark.parametrize("raw, shown", [
    ("notes.txt", "notes.txt"),
    ("../../etc/passwd.txt", "passwd.txt"),
    ("C:\\Users\\ana\\week1.pdf", "week1.pdf"),
    ("dir/sub/slides.pptx", "slides.pptx"),
    ("bad\x00name\x07.md", "badname.md"),
    ("   spaced.txt   ", "spaced.txt"),
    ("", "upload"),
    ("/", "upload"),
])
def test_display_name_keeps_only_a_safe_last_part(raw, shown):
    assert _display_name(raw) == shown


def test_display_name_is_cut_to_200_characters():
    assert len(_display_name("a" * 500 + ".txt")) == 200


@pytest.mark.parametrize("file_type, label", [
    ("pdf", "page"), ("pptx", "slide"), ("docx", ""), ("txt", ""), ("md", ""),
])
def test_unit_labels(file_type, label):
    assert _unit_label(file_type) == label


# --- Courses -----------------------------------------------------------------


def test_course_name_is_trimmed_and_blank_names_are_refused(client, uploads):
    sign_up(client)
    r = client.post("/api/courses", json={"name": "  Operating Systems  "})
    assert r.status_code == 201 and r.json()["name"] == "Operating Systems"
    assert client.post("/api/courses", json={"name": "   "}).status_code == 422
    assert client.post("/api/courses", json={"name": ""}).status_code == 422
    assert client.post("/api/courses", json={"name": "x" * 121}).status_code == 422


def test_course_limit_per_user(client, uploads, monkeypatch):
    monkeypatch.setattr(uploads_router, "MAX_COURSES_PER_USER", 2)
    sign_up(client)
    new_course(client, "A")
    new_course(client, "B")
    r = client.post("/api/courses", json={"name": "C"})
    assert r.status_code == 422 and "limit" in r.json()["detail"]
    # Another student has their own allowance.
    sign_up(client, "bob@example.edu")
    new_course(client, "A")


def test_courses_are_listed_in_order_with_document_counts(client, uploads):
    sign_up(client)
    a = new_course(client, "A")
    b = new_course(client, "B")
    upload(client, b, "notes.txt", TEXT)
    listed = client.get("/api/courses").json()
    assert [c["id"] for c in listed] == [a, b]
    assert [c["document_count"] for c in listed] == [0, 1]
    assert client.get(f"/api/courses/{b}").json()["document_count"] == 1


def test_viewer_cannot_upload_to_anything(client, uploads):
    sign_up(client, "viewer@example.edu", role="viewer")
    assert client.post("/api/courses", json={"name": "Mine"}).status_code == 403
    assert client.get("/api/courses").json() == []


def test_unknown_course_ids_are_404(client, uploads):
    sign_up(client)
    for path in ("/api/courses/999", "/api/courses/999/documents",
                 "/api/courses/999/passages"):
        assert client.get(path).status_code == 404
    assert client.delete("/api/courses/999").status_code == 404
    assert upload(client, 999, "notes.txt", TEXT).status_code == 404


# --- Uploads -----------------------------------------------------------------


def test_empty_file_is_refused(client, uploads):
    sign_up(client)
    cid = new_course(client)
    r = upload(client, cid, "notes.txt", b"")
    assert r.status_code == 422 and "empty" in r.json()["detail"]
    assert list(Path(uploads).rglob("*")) == []


def test_file_over_the_size_cap_is_refused_and_not_stored(client, uploads, monkeypatch):
    monkeypatch.setattr(uploads_router, "MAX_UPLOAD_BYTES", 100)
    sign_up(client)
    cid = new_course(client)
    r = upload(client, cid, "notes.txt", b"x" * 101)
    assert r.status_code == 413
    assert list(Path(uploads).rglob("*.txt")) == []
    assert upload(client, cid, "notes.txt", b"x" * 100).status_code == 201


def test_document_limit_per_course(client, uploads, monkeypatch):
    monkeypatch.setattr(uploads_router, "MAX_DOCUMENTS_PER_COURSE", 2)
    sign_up(client)
    cid = new_course(client)
    for i in range(2):
        assert upload(client, cid, f"n{i}.txt", TEXT).status_code == 201
    r = upload(client, cid, "n3.txt", TEXT)
    assert r.status_code == 422 and "limit" in r.json()["detail"]
    # A different course is not affected.
    other = new_course(client, "Other")
    assert upload(client, other, "n3.txt", TEXT).status_code == 201


@pytest.mark.parametrize("name", ["notes.TXT", "Notes.Md", "WEEK1.PDF"])
def test_file_type_ignores_case(client, uploads, name):
    sign_up(client)
    cid = new_course(client)
    data = make_pdf([TEXT.decode()]) if name.lower().endswith(".pdf") else TEXT
    assert upload(client, cid, name, data).status_code == 201


@pytest.mark.parametrize("name", ["notes", "notes.exe", "notes.txt.exe", "slides.ppt",
                                  "image.png", ".txt"])
def test_unsupported_types_are_refused(client, uploads, name):
    sign_up(client)
    cid = new_course(client)
    r = upload(client, cid, name, TEXT)
    if name == ".txt":
        # A name that is only an extension still has a type; it is accepted.
        assert r.status_code == 201
    else:
        assert r.status_code == 415


@pytest.mark.parametrize("kind", ["syllabus", "slides", "notes"])
def test_each_kind_can_be_chosen(client, uploads, kind):
    sign_up(client)
    cid = new_course(client)
    r = upload(client, cid, "a.txt", TEXT, kind=kind)
    assert r.status_code == 201 and r.json()["kind"] == kind


def test_text_upload_is_cited_by_file_name(client, uploads):
    sign_up(client)
    cid = new_course(client)
    r = upload(client, cid, "lecture.md", b"# Paging\n\nPages map to frames.")
    assert r.status_code == 201
    passages = client.get(f"/api/courses/{cid}/passages").json()
    assert passages and all(p["location"].startswith("lecture.md") for p in passages)


def test_same_file_twice_is_two_documents_with_two_stored_files(client, uploads):
    sign_up(client)
    cid = new_course(client)
    for _ in range(2):
        assert upload(client, cid, "notes.txt", TEXT).status_code == 201
    docs = client.get(f"/api/courses/{cid}/documents").json()
    assert len(docs) == 2 and docs[0]["id"] < docs[1]["id"]
    assert len(list(Path(uploads).rglob("*.txt"))) == 2


def test_stored_files_use_random_names_in_a_per_user_folder(client, uploads):
    sign_up(client)
    cid = new_course(client)
    upload(client, cid, "my secret notes.txt", TEXT)
    stored = list(Path(uploads).rglob("*.txt"))
    assert len(stored) == 1
    assert "secret" not in stored[0].name
    assert stored[0].parent.parent == Path(uploads)


# --- Deleting documents ---------------------------------------------------------


def test_delete_document_removes_its_passages_and_file(client, uploads):
    sign_up(client)
    cid = new_course(client)
    keep = upload(client, cid, "keep.txt", b"Keep this passage about caches.").json()
    gone = upload(client, cid, "gone.txt", b"Remove this passage about paging.").json()
    assert client.delete(f"/api/documents/{gone['id']}").status_code == 204
    docs = client.get(f"/api/courses/{cid}/documents").json()
    assert [d["id"] for d in docs] == [keep["id"]]
    texts = [p["text"] for p in client.get(f"/api/courses/{cid}/passages").json()]
    assert all("Remove" not in t for t in texts)
    assert len(list(Path(uploads).rglob("*.txt"))) == 1
    assert client.delete(f"/api/documents/{gone['id']}").status_code == 404


def test_delete_document_survives_a_missing_file(client, uploads):
    sign_up(client)
    cid = new_course(client)
    doc = upload(client, cid, "notes.txt", TEXT).json()
    for f in Path(uploads).rglob("*.txt"):
        f.unlink()
    assert client.delete(f"/api/documents/{doc['id']}").status_code == 204


def test_another_student_cannot_delete_my_document(client, uploads):
    sign_up(client)
    cid = new_course(client)
    doc = upload(client, cid, "notes.txt", TEXT).json()
    sign_up(client, "bob@example.edu")
    assert client.delete(f"/api/documents/{doc['id']}").status_code == 404
    client.cookies.clear()
    client.post("/api/auth/login", json={"email": "ana@example.edu", "password": PASSWORD})
    assert len(client.get(f"/api/courses/{cid}/documents").json()) == 1


# --- Passage ids -------------------------------------------------------------------


@pytest.mark.parametrize("pid", ["42", "p", "pabc", "p-1", "x42", "p4 2", "p%00"])
def test_malformed_passage_ids_are_404(client, uploads, pid):
    sign_up(client)
    assert client.get(f"/api/passages/{pid}").status_code == 404


def test_file_with_almost_no_text_is_refused(client, uploads):
    sign_up(client)
    cid = new_course(client)
    r = upload(client, cid, "notes.txt", b"Too short.")
    assert r.status_code == 422
    assert list(Path(uploads).rglob("*.txt")) == []
