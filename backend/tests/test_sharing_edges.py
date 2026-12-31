"""More sharing cases: the viewer's list, odd ids, email matching and a
student (not a viewer) receiving a share (threat model T6)."""

import pytest

from app.ai import MockModelClient
from app.main import app
from app.maps.router import model_client
from tests.test_maps import (
    CACHE_TEXT,
    WRITE_TEXT,
    course_with_notes,
    sign_up,
    two_node_map,
)
from tests.test_sharing import (
    OWNER,
    VIEWER,
    owner_with_map,
    share,
    sign_in,
    sign_up_viewer,
)


@pytest.fixture
def uploads(tmp_path, monkeypatch):
    monkeypatch.setenv("UPLOAD_DIR", str(tmp_path))
    return tmp_path


@pytest.fixture
def model(client):
    mock = MockModelClient()
    app.dependency_overrides[model_client] = lambda: mock
    return mock


def second_map(client, model, name="Second course"):
    """Another course and map for the signed-in owner. Returns the map id."""
    cid, (p_cache, p_write) = course_with_notes(client, CACHE_TEXT, WRITE_TEXT)
    model.responses.append(two_node_map(p_cache, p_write))
    r = client.post(f"/api/courses/{cid}/maps")
    assert r.status_code == 201, r.text
    return r.json()["id"]


def test_viewer_list_shows_newest_share_first_with_counts(client, uploads, model):
    _, first, _ = owner_with_map(client, model)
    second = second_map(client, model)
    share(client, first)
    share(client, second)
    sign_up_viewer(client)
    listed = client.get("/api/shared-maps").json()
    assert [m["map_id"] for m in listed] == [second, first]
    for m in listed:
        assert m["owner_email"] == OWNER
        assert m["node_count"] == 2 and m["edge_count"] == 1


def test_viewer_with_nothing_shared_sees_an_empty_list(client):
    sign_up_viewer(client)
    assert client.get("/api/shared-maps").json() == []


def test_share_matches_the_viewer_email_whatever_its_case(client, uploads, model):
    _, map_id, _ = owner_with_map(client, model)
    share(client, map_id, "TA@EXAMPLE.EDU")
    sign_up_viewer(client, "Ta@Example.Edu")
    assert client.get(f"/api/shared-maps/{map_id}").status_code == 200


def test_a_student_account_can_also_receive_a_share(client, uploads, model):
    _, map_id, _ = owner_with_map(client, model)
    share(client, map_id, "bo@example.edu")
    sign_up(client, "bo@example.edu")
    assert client.get(f"/api/shared-maps/{map_id}").status_code == 200
    # ...and still has their own courses as usual.
    assert client.post("/api/courses", json={"name": "Bo's course"}).status_code == 201


def test_sharing_an_unknown_map_is_404(client, uploads, model):
    owner_with_map(client, model)
    r = client.post("/api/maps/99999/shares", json={"email": VIEWER})
    assert r.status_code == 404
    assert client.get("/api/maps/99999/shares").status_code == 404


def test_removing_an_unknown_share_is_404(client, uploads, model):
    owner_with_map(client, model)
    assert client.delete("/api/shares/99999").status_code == 404


def test_removing_a_share_twice_is_404_the_second_time(client, uploads, model):
    _, map_id, _ = owner_with_map(client, model)
    share_id = share(client, map_id)["id"]
    assert client.delete(f"/api/shares/{share_id}").status_code == 204
    assert client.delete(f"/api/shares/{share_id}").status_code == 404
    assert client.get(f"/api/maps/{map_id}/shares").json() == []


@pytest.mark.parametrize("pid", ["42", "p", "px", "p-1", "q1", "p1.5"])
def test_malformed_shared_passage_ids_are_404(client, uploads, model, pid):
    _, map_id, _ = owner_with_map(client, model)
    share(client, map_id)
    sign_up_viewer(client)
    assert client.get(f"/api/shared-maps/{map_id}/passages/{pid}").status_code == 404


def test_shared_passage_needs_a_share_of_that_exact_map(client, uploads, model):
    _, first, (p_cache, _) = owner_with_map(client, model)
    second = second_map(client, model)
    share(client, second)
    sign_up_viewer(client)
    # The passage is cited by the first map, which was not shared.
    assert client.get(f"/api/shared-maps/{first}/passages/{p_cache}").status_code == 404


def test_owner_cannot_use_the_viewer_routes_for_their_own_map(client, uploads, model):
    _, map_id, (p_cache, _) = owner_with_map(client, model)
    # Owners use /api/maps; the shared routes need a share row for their email.
    assert client.get(f"/api/shared-maps/{map_id}").status_code == 404
    assert client.get(f"/api/shared-maps/{map_id}/passages/{p_cache}").status_code == 404


def test_shares_list_is_oldest_first(client, uploads, model):
    _, map_id, _ = owner_with_map(client, model)
    for email in ("c@example.edu", "a@example.edu", "b@example.edu"):
        share(client, map_id, email)
    emails = [s["email"] for s in client.get(f"/api/maps/{map_id}/shares").json()]
    assert emails == ["c@example.edu", "a@example.edu", "b@example.edu"]


def test_viewer_signing_back_in_still_sees_the_map(client, uploads, model):
    _, map_id, _ = owner_with_map(client, model)
    share(client, map_id)
    sign_up_viewer(client)
    sign_in(client, VIEWER)
    assert client.get(f"/api/shared-maps/{map_id}").status_code == 200
