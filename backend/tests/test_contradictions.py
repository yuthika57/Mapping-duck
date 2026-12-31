"""Contradiction checks through the API: run, read, resolve, delete, owner
checks and model failures."""

import pytest

from app.ai import MockModelClient, ModelOutputError, ModelUnavailableError
from app.contradictions import router as contradictions_router
from app.main import app
from app.maps.router import model_client
from tests.test_maps import sign_up

NOTES_TEXT = "Write-through: the cache updates memory later, when the block is evicted."
SLIDES_TEXT = "A write-through cache updates the cache and memory at the same time."
SYLLABUS_TEXT = "Exam 1 covers caches, write policies and virtual memory."


@pytest.fixture
def uploads(tmp_path, monkeypatch):
    monkeypatch.setenv("UPLOAD_DIR", str(tmp_path))
    return tmp_path


@pytest.fixture
def model(client):
    mock = MockModelClient()
    app.dependency_overrides[model_client] = lambda: mock
    return mock


def upload(client, cid, name, text, kind):
    r = client.post(f"/api/courses/{cid}/documents",
                    files={"file": (name, text.encode())}, data={"kind": kind})
    assert r.status_code == 201, r.text


def course(client, *files):
    """A course with (name, text, kind) files; returns (course_id, passage ids)."""
    cid = client.post("/api/courses", json={"name": "Systems"}).json()["id"]
    for name, text, kind in files:
        upload(client, cid, name, text, kind)
    ids = [p["id"] for p in client.get(f"/api/courses/{cid}/passages").json()]
    return cid, ids


def standard_course(client):
    return course(client, ("my-notes.txt", NOTES_TEXT, "notes"),
                  ("week5-slides.txt", SLIDES_TEXT, "slides"),
                  ("syllabus.txt", SYLLABUS_TEXT, "syllabus"))


def reply(p_notes, p_slides, **extra):
    return {"contradictions": [{
        "topic": "Write-through timing",
        "notes_claim": "Write-through updates memory later.",
        "notes_citation": {"passage_id": p_notes,
                           "quote": "updates memory later, when the block is evicted"},
        "materials_claim": "Write-through updates cache and memory together.",
        "materials_citation": {"passage_id": p_slides,
                               "quote": "updates the cache and memory at the same time"},
        "confidence": 0.9,
        **extra,
    }]}


def run(client, model, cid, p_notes, p_slides):
    model.responses.append(reply(p_notes, p_slides))
    r = client.post(f"/api/courses/{cid}/contradiction-checks")
    assert r.status_code == 201, r.text
    return r.json()


def test_run_check_cites_both_sides_and_never_picks_one(client, uploads, model):
    sign_up(client, "ana@example.edu")
    cid, (p_notes, p_slides, p_syllabus) = standard_course(client)

    check = run(client, model, cid, p_notes, p_slides)
    assert check["stale"] is False and check["removed_count"] == 0
    assert check["notes_count"] == 1 and check["materials_count"] == 2
    [item] = check["contradictions"]
    assert item["notes"] == {
        "claim": "Write-through updates memory later.", "passage_id": p_notes,
        "location": "my-notes.txt", "quote": "updates memory later, when the block is evicted",
    }
    assert item["materials"]["passage_id"] == p_slides
    assert item["materials"]["location"] == "week5-slides.txt"
    assert item["resolution"] is None and item["resolved_at"] is None

    # The model was told which ids are notes and which are slides or syllabus.
    instructions, passages = model.calls[-1].contents
    assert f"NOTES passage ids: {p_notes}" in instructions
    assert f"MATERIALS passage ids: {p_slides}, {p_syllabus}" in instructions
    assert NOTES_TEXT in passages and SLIDES_TEXT in passages

    # The latest check and the check by id read back the same.
    assert client.get(f"/api/courses/{cid}/contradiction-checks/latest").json() == check
    assert client.get(f"/api/contradiction-checks/{check['id']}").json() == check


def test_contradiction_on_the_wrong_side_is_dropped(client, uploads, model):
    sign_up(client, "ana@example.edu")
    cid, (p_notes, p_slides, _) = standard_course(client)
    # The model swaps the sides: the "notes" quote is from the slides.
    model.responses.append({"contradictions": [{
        **reply(p_notes, p_slides)["contradictions"][0],
        "notes_citation": {"passage_id": p_slides,
                           "quote": "updates the cache and memory at the same time"},
    }]})
    r = client.post(f"/api/courses/{cid}/contradiction-checks")
    assert r.status_code == 201
    assert r.json()["contradictions"] == [] and r.json()["removed_count"] == 1


def test_no_contradictions_is_saved(client, uploads, model):
    sign_up(client, "ana@example.edu")
    cid, _ = standard_course(client)
    r = client.post(f"/api/courses/{cid}/contradiction-checks")  # empty reply
    assert r.status_code == 201 and r.json()["contradictions"] == []
    assert client.get(f"/api/courses/{cid}/contradiction-checks/latest").status_code == 200


def test_resolve_and_clear(client, uploads, model):
    sign_up(client, "ana@example.edu")
    cid, (p_notes, p_slides, _) = standard_course(client)
    item_id = run(client, model, cid, p_notes, p_slides)["contradictions"][0]["id"]

    r = client.patch(f"/api/contradictions/{item_id}", json={"resolution": "office_hours"})
    assert r.status_code == 200
    assert r.json()["resolution"] == "office_hours" and r.json()["resolved_at"]
    latest = client.get(f"/api/courses/{cid}/contradiction-checks/latest").json()
    assert latest["contradictions"][0]["resolution"] == "office_hours"

    r = client.patch(f"/api/contradictions/{item_id}", json={"resolution": None})
    assert r.json()["resolution"] is None and r.json()["resolved_at"] is None

    r = client.patch(f"/api/contradictions/{item_id}", json={"resolution": "notes_are_right"})
    assert r.status_code == 422


def test_needs_notes_and_materials(client, uploads, model):
    sign_up(client, "ana@example.edu")
    only_notes, _ = course(client, ("my-notes.txt", NOTES_TEXT, "notes"))
    only_slides, _ = course(client, ("week5.txt", SLIDES_TEXT, "slides"))
    for cid in (only_notes, only_slides):
        r = client.post(f"/api/courses/{cid}/contradiction-checks")
        assert r.status_code == 422 and "notes file" in r.json()["detail"]
    assert model.calls == []
    assert client.get(f"/api/courses/{only_notes}/contradiction-checks/latest").status_code == 404


def test_deleted_file_marks_stale_and_keeps_the_quote(client, uploads, model):
    sign_up(client, "ana@example.edu")
    cid, (p_notes, p_slides, _) = standard_course(client)
    check = run(client, model, cid, p_notes, p_slides)

    docs = client.get(f"/api/courses/{cid}/documents").json()
    slides = next(d for d in docs if d["filename"] == "week5-slides.txt")
    assert client.delete(f"/api/documents/{slides['id']}").status_code == 204

    after = client.get(f"/api/contradiction-checks/{check['id']}").json()
    assert after["stale"] is True
    side = after["contradictions"][0]["materials"]
    assert side["passage_id"] is None and side["location"] is None
    assert side["quote"] == "updates the cache and memory at the same time"


def test_other_users_get_404(client, uploads, model):
    sign_up(client, "ana@example.edu")
    cid, (p_notes, p_slides, _) = standard_course(client)
    check = run(client, model, cid, p_notes, p_slides)
    item_id = check["contradictions"][0]["id"]

    sign_up(client, "ben@example.edu")
    assert client.post(f"/api/courses/{cid}/contradiction-checks").status_code == 404
    assert client.get(f"/api/courses/{cid}/contradiction-checks/latest").status_code == 404
    assert client.get(f"/api/contradiction-checks/{check['id']}").status_code == 404
    assert client.delete(f"/api/contradiction-checks/{check['id']}").status_code == 404
    r = client.patch(f"/api/contradictions/{item_id}", json={"resolution": "trust_notes"})
    assert r.status_code == 404

    # Ben's own check cannot cite Ana's passages: they are not in his scope.
    ben_cid, (_, b_slides, _) = standard_course(client)
    model.responses.append(reply(p_notes, b_slides))
    r = client.post(f"/api/courses/{ben_cid}/contradiction-checks")
    assert r.status_code == 201 and r.json()["contradictions"] == []
    assert p_notes not in model.calls[-1].contents[1]


def test_signed_out_gets_401(client):
    client.cookies.clear()
    assert client.post("/api/courses/1/contradiction-checks").status_code == 401
    assert client.patch("/api/contradictions/1", json={"resolution": None}).status_code == 401


def test_delete_check(client, uploads, model):
    sign_up(client, "ana@example.edu")
    cid, (p_notes, p_slides, _) = standard_course(client)
    check = run(client, model, cid, p_notes, p_slides)
    assert client.delete(f"/api/contradiction-checks/{check['id']}").status_code == 204
    assert client.get(f"/api/contradiction-checks/{check['id']}").status_code == 404
    item_id = check["contradictions"][0]["id"]
    assert client.patch(f"/api/contradictions/{item_id}",
                        json={"resolution": None}).status_code == 404


def test_limit_on_saved_checks(client, uploads, model, monkeypatch):
    monkeypatch.setattr(contradictions_router, "MAX_CHECKS_PER_COURSE", 1)
    sign_up(client, "ana@example.edu")
    cid, _ = standard_course(client)
    assert client.post(f"/api/courses/{cid}/contradiction-checks").status_code == 201
    r = client.post(f"/api/courses/{cid}/contradiction-checks")
    assert r.status_code == 422 and "limit" in r.json()["detail"]


@pytest.mark.parametrize(
    ("error", "code"),
    [(ModelUnavailableError("timeout"), 503), (ModelOutputError("bad json"), 502)],
)
def test_model_failures(client, uploads, model, error, code):
    sign_up(client, "ana@example.edu")
    cid, _ = standard_course(client)
    model.responses.append(error)
    r = client.post(f"/api/courses/{cid}/contradiction-checks")
    assert r.status_code == code
    assert client.get(f"/api/courses/{cid}/contradiction-checks/latest").status_code == 404


def test_too_large(client, uploads, model, monkeypatch):
    import app.ai.contradictions as ai

    monkeypatch.setattr(ai, "MAX_INPUT_CHARS", 10)
    sign_up(client, "ana@example.edu")
    cid, _ = standard_course(client)
    assert client.post(f"/api/courses/{cid}/contradiction-checks").status_code == 413
    assert model.calls == []
