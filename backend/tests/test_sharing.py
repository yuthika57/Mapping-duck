"""Read-only map sharing and the viewer role: who can share, who can see a
shared map, what a viewer can and cannot reach, and that removing a share
cuts access at once (threat model T6)."""

import pytest

from app.ai import MockModelClient
from app.main import app
from app.maps.router import model_client
from app.sharing.router import MAX_SHARES_PER_MAP
from tests.test_maps import (
    CACHE_TEXT,
    PASSWORD,
    WRITE_TEXT,
    course_with_notes,
    sign_up,
    two_node_map,
)

OWNER = "ana@example.edu"
VIEWER = "ta@example.edu"


@pytest.fixture
def uploads(tmp_path, monkeypatch):
    monkeypatch.setenv("UPLOAD_DIR", str(tmp_path))
    return tmp_path


@pytest.fixture
def model(client):
    mock = MockModelClient()
    app.dependency_overrides[model_client] = lambda: mock
    return mock


def sign_in(client, email):
    client.cookies.clear()
    r = client.post("/api/auth/login", json={"email": email, "password": PASSWORD})
    assert r.status_code == 200, r.text


def sign_up_viewer(client, email=VIEWER):
    client.cookies.clear()
    r = client.post("/api/auth/register",
                    json={"email": email, "password": PASSWORD, "role": "viewer"})
    assert r.status_code == 201, r.text
    assert r.json()["role"] == "viewer"


def owner_with_map(client, model):
    """Ana, signed in, with a two-node map. Returns (course_id, map_id, passage ids)."""
    sign_up(client, OWNER)
    cid, (p_cache, p_write) = course_with_notes(client, CACHE_TEXT, WRITE_TEXT)
    model.responses.append(two_node_map(p_cache, p_write))
    r = client.post(f"/api/courses/{cid}/maps")
    assert r.status_code == 201, r.text
    return cid, r.json()["id"], (p_cache, p_write)


def share(client, map_id, email=VIEWER, status=201):
    r = client.post(f"/api/maps/{map_id}/shares", json={"email": email})
    assert r.status_code == status, r.text
    return r.json()


# --- Sign-up ------------------------------------------------------------------


def test_sign_up_as_student_by_default_or_as_viewer_never_admin(client):
    sign_up(client, OWNER)
    assert client.get("/api/auth/me").json()["role"] == "student"
    sign_up_viewer(client)
    assert client.get("/api/auth/me").json()["role"] == "viewer"
    client.cookies.clear()
    r = client.post("/api/auth/register",
                    json={"email": "eve@example.edu", "password": PASSWORD, "role": "admin"})
    assert r.status_code == 422


def test_viewer_cannot_create_a_course(client):
    sign_up_viewer(client)
    r = client.post("/api/courses", json={"name": "Mine"})
    assert r.status_code == 403
    assert client.get("/api/courses").json() == []


# --- Sharing ------------------------------------------------------------------


def test_owner_shares_lists_and_resharing_returns_the_same_share(client, uploads, model):
    _, map_id, _ = owner_with_map(client, model)
    first = share(client, map_id, " TA@Example.edu ")
    assert first["email"] == VIEWER  # normalized
    again = share(client, map_id, VIEWER, status=200)
    assert again["id"] == first["id"]
    assert [s["email"] for s in client.get(f"/api/maps/{map_id}/shares").json()] == [VIEWER]


def test_share_checks_the_email(client, uploads, model):
    _, map_id, _ = owner_with_map(client, model)
    assert "valid email" in share(client, map_id, "not-an-email", status=422)["detail"]
    assert "already yours" in share(client, map_id, OWNER, status=422)["detail"]


def test_at_most_max_shares_per_map(client, uploads, model, monkeypatch):
    monkeypatch.setattr("app.sharing.router.MAX_SHARES_PER_MAP", 2)
    _, map_id, _ = owner_with_map(client, model)
    share(client, map_id, "a@example.edu")
    share(client, map_id, "b@example.edu")
    assert "at most 2" in share(client, map_id, "c@example.edu", status=422)["detail"]
    assert MAX_SHARES_PER_MAP == 20


def test_only_the_owner_can_share_list_or_unshare(client, uploads, model):
    _, map_id, _ = owner_with_map(client, model)
    share_id = share(client, map_id)["id"]
    sign_up(client, "bo@example.edu")
    assert client.post(f"/api/maps/{map_id}/shares", json={"email": "x@example.edu"}).status_code == 404
    assert client.get(f"/api/maps/{map_id}/shares").status_code == 404
    assert client.delete(f"/api/shares/{share_id}").status_code == 404


# --- The viewer's side ----------------------------------------------------------


def test_viewer_sees_the_shared_map_and_its_cited_passages(client, uploads, model):
    _, map_id, (p_cache, _) = owner_with_map(client, model)
    share(client, map_id)

    sign_up_viewer(client)
    (item,) = client.get("/api/shared-maps").json()
    assert (item["map_id"], item["course_name"], item["owner_email"]) == (map_id, "Systems", OWNER)
    assert (item["node_count"], item["edge_count"]) == (2, 1)

    shared = client.get(f"/api/shared-maps/{map_id}").json()
    assert [n["label"] for n in shared["nodes"]] == ["Cache", "Write-through"]
    assert shared["nodes"][0]["citations"][0]["passage_id"] == p_cache
    r = client.get(f"/api/shared-maps/{map_id}/passages/{p_cache}")
    assert r.status_code == 200
    assert "processor" in r.json()["text"]


def test_share_made_before_the_viewer_signs_up_still_works(client, uploads, model):
    # Sharing does not need an account, so it reveals nothing about accounts.
    _, map_id, _ = owner_with_map(client, model)
    share(client, map_id, "new@example.edu")
    sign_up_viewer(client, "new@example.edu")
    assert client.get(f"/api/shared-maps/{map_id}").status_code == 200


def test_viewer_reaches_nothing_else_of_the_owner(client, uploads, model):
    cid, map_id, (p_cache, _) = owner_with_map(client, model)
    share(client, map_id)
    # A second map and a passage the shared map does not cite.
    r = client.post(f"/api/courses/{cid}/documents",
                    files={"file": ("week6.txt", b"Write-back caches delay the write.")})
    uncited = [p["id"] for p in client.get(f"/api/courses/{cid}/passages").json()][-1]

    sign_up_viewer(client)
    assert r.status_code == 201
    for path in (
        f"/api/maps/{map_id}",  # the owner's own route
        f"/api/maps/{map_id}/explanations",
        f"/api/courses/{cid}",
        f"/api/courses/{cid}/passages",
        f"/api/courses/{cid}/notebook",
        f"/api/passages/{p_cache}",
        f"/api/shared-maps/{map_id}/passages/{uncited}",
        f"/api/shared-maps/{map_id}/passages/bogus",
    ):
        assert client.get(path).status_code == 404, path


def test_someone_the_map_was_not_shared_with_gets_404(client, uploads, model):
    _, map_id, (p_cache, _) = owner_with_map(client, model)
    share(client, map_id)
    sign_up_viewer(client, "other@example.edu")
    assert client.get("/api/shared-maps").json() == []
    assert client.get(f"/api/shared-maps/{map_id}").status_code == 404
    assert client.get(f"/api/shared-maps/{map_id}/passages/{p_cache}").status_code == 404


def test_unsharing_cuts_access_at_once(client, uploads, model):
    _, map_id, _ = owner_with_map(client, model)
    share_id = share(client, map_id)["id"]
    sign_up_viewer(client)
    assert client.get(f"/api/shared-maps/{map_id}").status_code == 200

    sign_in(client, OWNER)
    assert client.delete(f"/api/shares/{share_id}").status_code == 204
    assert client.get(f"/api/maps/{map_id}/shares").json() == []

    sign_in(client, VIEWER)
    assert client.get("/api/shared-maps").json() == []
    assert client.get(f"/api/shared-maps/{map_id}").status_code == 404


def test_deleting_the_map_removes_its_shares(client, uploads, model):
    _, map_id, _ = owner_with_map(client, model)
    share(client, map_id)
    assert client.delete(f"/api/maps/{map_id}").status_code == 204
    sign_up_viewer(client)
    assert client.get("/api/shared-maps").json() == []
    assert client.get(f"/api/shared-maps/{map_id}").status_code == 404


def test_signed_out_is_401(client):
    assert client.get("/api/shared-maps").status_code == 401
    assert client.post("/api/maps/1/shares", json={"email": VIEWER}).status_code == 401


# --- More viewer limits (added with the Shared with me screen) -----------------


def test_viewer_cannot_change_or_study_a_shared_map(client, uploads, model):
    # Read-only means read-only: every write on the shared map is refused and
    # the map is unchanged afterwards.
    _, map_id, _ = owner_with_map(client, model)
    share(client, map_id)
    sign_up_viewer(client)
    before = client.get(f"/api/shared-maps/{map_id}").json()
    model_calls = len(model.calls)
    text = {"topic": ["n1"], "text": "A cache keeps recent data close to the processor."}
    for method, path, body in (
        ("post", f"/api/maps/{map_id}/explanations", text),
        ("post", f"/api/maps/{map_id}/follow-up", text),
        ("post", f"/api/maps/{map_id}/exams", {"request_id": "00000000-0000-4000-8000-000000000001"}),
        ("post", f"/api/maps/{map_id}/shares", {"email": "x@example.edu"}),
        ("get", f"/api/maps/{map_id}/shares", None),
        ("delete", f"/api/maps/{map_id}", None),
    ):
        r = client.request(method.upper(), path, json=body)
        assert r.status_code in (403, 404), (method, path, r.status_code, r.text)
    assert len(model.calls) == model_calls  # nothing reached the model
    assert client.get(f"/api/shared-maps/{map_id}").json() == before


def test_shared_maps_are_listed_newest_first_across_owners(client, uploads, model):
    _, first, _ = owner_with_map(client, model)
    share(client, first)
    sign_up(client, "bo@example.edu")
    cid, (p_cache, p_write) = course_with_notes(client, CACHE_TEXT, WRITE_TEXT)
    model.responses.append(two_node_map(p_cache, p_write))
    second = client.post(f"/api/courses/{cid}/maps").json()["id"]
    share(client, second)

    sign_up_viewer(client)
    items = client.get("/api/shared-maps").json()
    assert [i["map_id"] for i in items] == [second, first]
    assert [i["owner_email"] for i in items] == ["bo@example.edu", OWNER]


@pytest.mark.parametrize("bad", ["p", "px", "p1x", "1", "P1", "p-1", "p%201"])
def test_malformed_passage_ids_are_404(client, uploads, model, bad):
    _, map_id, _ = owner_with_map(client, model)
    share(client, map_id)
    sign_up_viewer(client)
    assert client.get(f"/api/shared-maps/{map_id}/passages/{bad}").status_code == 404


def test_a_student_account_can_also_open_a_map_shared_with_it(client, uploads, model):
    # Sharing goes by email, not role: a classmate with their own courses sees
    # the shared map too, and still cannot use the owner's routes.
    _, map_id, _ = owner_with_map(client, model)
    share(client, map_id, "bo@example.edu")
    sign_up(client, "bo@example.edu")
    assert client.get(f"/api/shared-maps/{map_id}").status_code == 200
    assert client.get(f"/api/maps/{map_id}").status_code == 404


def test_deleting_the_cited_file_hides_its_passage_from_the_viewer(client, uploads, model):
    cid, map_id, (p_cache, _) = owner_with_map(client, model)
    share(client, map_id)
    doc_id = client.get(f"/api/courses/{cid}/documents").json()[0]["id"]
    assert client.delete(f"/api/documents/{doc_id}").status_code == 204
    sign_up_viewer(client)
    assert client.get(f"/api/shared-maps/{map_id}/passages/{p_cache}").status_code == 404


def test_logs_never_hold_email_addresses(client, uploads, model, caplog):
    caplog.set_level("INFO")
    _, map_id, _ = owner_with_map(client, model)
    share_id = share(client, map_id)["id"]
    client.delete(f"/api/shares/{share_id}")
    sharing_logs = [r.getMessage() for r in caplog.records if r.name == "app.sharing.router"]
    assert any("map shared" in m for m in sharing_logs)
    assert any("map unshared" in m for m in sharing_logs)
    assert not any("@" in m for m in sharing_logs)
