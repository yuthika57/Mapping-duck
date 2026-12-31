"""The notebook and review endpoints turn service results into JSON. These
tests hand the endpoints a known Notebook / Review (no compare or quiz runs
needed) and check every field of the response."""

from datetime import datetime
from types import SimpleNamespace

import pytest

from app.notebook import router as notebook_router
from app.notebook.review import Review, ReviewItem
from app.notebook.service import Entry, Notebook
from tests.test_uploads import new_course, sign_up

OPENED = datetime(2026, 12, 1, 9, 30)
FIXED = datetime(2026, 12, 2, 14, 0)


@pytest.fixture
def uploads(tmp_path, monkeypatch):
    monkeypatch.setenv("UPLOAD_DIR", str(tmp_path))
    return tmp_path


def passage(pid=42, location="week5.pdf, page 3"):
    return SimpleNamespace(public_id=f"p{pid}", location=location)


def flag(*, passage_=None, quote="Write-back waits until eviction.",
         reason="Your answer says memory is updated at once.",
         student_quote="it writes to memory right away", explanation_id=7):
    return SimpleNamespace(passage=passage_, quote=quote, reason=reason,
                           student_quote=student_quote, explanation_id=explanation_id)


def node(key="n2", map_id=5, node_id=20, label="Write-back"):
    return SimpleNamespace(key=key, map_id=map_id, id=node_id, label=label)


def open_entry(label="Write-back", color="red", reds=1, grays=0, misses=0, **flag_args):
    return Entry(key=label.lower(), label=label, node=node(label=label), open=True,
                 color=color, flag=flag(**flag_args), opened_at=OPENED,
                 red_count=reds, gray_count=grays, quiz_misses=misses)


def fixed_entry(label="Locality", key="n3"):
    return Entry(key=label.lower(), label=label, node=node(key=key, label=label),
                 fixed_at=FIXED, correct=True)


@pytest.fixture
def course(client, uploads):
    sign_up(client, "ana@example.edu")
    return new_course(client)


@pytest.fixture
def serve(monkeypatch):
    """serve(notebook=..., review=...): what the endpoints will be given."""

    def _serve(notebook=None, review=None):
        if notebook is not None:
            monkeypatch.setattr(notebook_router, "build_notebook", lambda db, u, c: notebook)
        if review is not None:
            monkeypatch.setattr(notebook_router, "build_review", lambda db, u, c: review)

    return _serve


# --- GET /notebook ------------------------------------------------------------------


def test_empty_notebook_shape(client, course, serve):
    serve(notebook=Notebook())
    body = client.get(f"/api/courses/{course}/notebook").json()
    assert body == {
        "course_id": course, "open_count": 0, "fixed_count": 0,
        "concept_count": 0, "correct_count": 0, "open": [], "fixed": [],
    }


def test_open_item_has_every_field(client, course, serve):
    serve(notebook=Notebook(open_items=[open_entry(passage_=passage(), reds=2, grays=1,
                                                   misses=3)]))
    [item] = client.get(f"/api/courses/{course}/notebook").json()["open"]
    assert item == {
        "map_id": 5,
        "node_id": "n2",
        "label": "Write-back",
        "color": "red",
        "reason": "Your answer says memory is updated at once.",
        "citation": {"passage_id": "p42", "location": "week5.pdf, page 3",
                     "quote": "Write-back waits until eviction."},
        "student_quote": "it writes to memory right away",
        "explanation_id": 7,
        "opened_at": "2026-12-01T09:30:00",
        "times_red": 2,
        "times_gray": 1,
        "quiz_misses": 3,
    }


def test_citation_is_null_when_the_file_was_deleted(client, course, serve):
    serve(notebook=Notebook(open_items=[open_entry(passage_=None)]))
    [item] = client.get(f"/api/courses/{course}/notebook").json()["open"]
    assert item["citation"] is None


def test_missing_quote_becomes_an_empty_string(client, course, serve):
    serve(notebook=Notebook(open_items=[open_entry(passage_=passage(), quote=None)]))
    [item] = client.get(f"/api/courses/{course}/notebook").json()["open"]
    assert item["citation"]["quote"] == ""


def test_gray_item_may_have_no_student_quote(client, course, serve):
    serve(notebook=Notebook(open_items=[open_entry(color="gray", reds=0, grays=1,
                                                   student_quote=None)]))
    [item] = client.get(f"/api/courses/{course}/notebook").json()["open"]
    assert item["color"] == "gray" and item["student_quote"] is None


def test_fixed_items_and_counts(client, course, serve):
    nb = Notebook(open_items=[open_entry()],
                  fixed_items=[fixed_entry("Locality", "n3"), fixed_entry("TLB", "n4")],
                  newest_map_id=5, concept_count=9, correct_count=4)
    serve(notebook=nb)
    body = client.get(f"/api/courses/{course}/notebook").json()
    assert body["open_count"] == 1 and body["fixed_count"] == 2
    assert body["concept_count"] == 9 and body["correct_count"] == 4
    assert body["fixed"] == [
        {"map_id": 5, "node_id": "n3", "label": "Locality", "fixed_at": "2026-12-02T14:00:00"},
        {"map_id": 5, "node_id": "n4", "label": "TLB", "fixed_at": "2026-12-02T14:00:00"},
    ]


def test_open_items_keep_the_service_order(client, course, serve):
    entries = [open_entry(label) for label in ("Zeta", "Alpha", "Mid")]
    serve(notebook=Notebook(open_items=entries))
    labels = [i["label"] for i in client.get(f"/api/courses/{course}/notebook").json()["open"]]
    assert labels == ["Zeta", "Alpha", "Mid"]


# --- GET /review ------------------------------------------------------------------------


def test_empty_review_shape(client, course, serve):
    serve(review=Review(items=[], open_count=0, skipped_count=0))
    assert client.get(f"/api/courses/{course}/review").json() == {
        "course_id": course, "open_count": 0, "skipped_count": 0, "items": [],
    }


def test_review_item_has_every_field(client, course, serve):
    entry = open_entry(reds=1, grays=2, misses=1)
    serve(review=Review(items=[ReviewItem(entry=entry, quiz_id=31)],
                        open_count=3, skipped_count=2))
    body = client.get(f"/api/courses/{course}/review").json()
    assert body["open_count"] == 3 and body["skipped_count"] == 2
    assert body["items"] == [{
        "map_id": 5, "node_id": "n2", "label": "Write-back", "color": "red",
        "quiz_id": 31, "times_red": 1, "times_gray": 2, "quiz_misses": 1,
    }]


def test_review_item_without_a_saved_quiz(client, course, serve):
    serve(review=Review(items=[ReviewItem(entry=open_entry(), quiz_id=None)],
                        open_count=1, skipped_count=0))
    [item] = client.get(f"/api/courses/{course}/review").json()["items"]
    assert item["quiz_id"] is None


# --- Access -------------------------------------------------------------------------------


@pytest.mark.parametrize("path", ["notebook", "review"])
def test_unknown_course_is_404_before_building_anything(client, course, monkeypatch, path):
    def boom(*args):
        raise AssertionError("should not build for a course the user does not own")

    monkeypatch.setattr(notebook_router, "build_notebook", boom)
    monkeypatch.setattr(notebook_router, "build_review", boom)
    assert client.get(f"/api/courses/{course + 999}/{path}").status_code == 404


@pytest.mark.parametrize("path", ["notebook", "review"])
def test_another_students_course_is_404(client, course, path):
    sign_up(client, "bob@example.edu")
    assert client.get(f"/api/courses/{course}/{path}").status_code == 404


@pytest.mark.parametrize("path", ["notebook", "review"])
def test_non_numeric_course_id_is_422(client, course, path):
    assert client.get(f"/api/courses/abc/{path}").status_code == 422
