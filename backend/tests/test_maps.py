"""Concept maps through the API: build, read, list, delete, owner checks and
model failures. The model is a MockModelClient with queued replies."""

import pytest

from app.ai import MockModelClient, ModelOutputError, ModelUnavailableError
from app.main import app
from app.maps.router import model_client

PASSWORD = "correct horse battery"
CACHE_TEXT = (
    "A cache stores recently used data close to the processor. "
    "Caches exploit temporal locality and spatial locality."
)
WRITE_TEXT = "Write-through caches write every store to memory immediately."


@pytest.fixture
def uploads(tmp_path, monkeypatch):
    monkeypatch.setenv("UPLOAD_DIR", str(tmp_path))
    return tmp_path


@pytest.fixture
def model(client):
    """The mock model the map endpoint will use. Queue replies on .responses."""
    mock = MockModelClient()
    app.dependency_overrides[model_client] = lambda: mock
    return mock


def sign_up(client, email):
    client.cookies.clear()
    r = client.post("/api/auth/register", json={"email": email, "password": PASSWORD})
    assert r.status_code == 201


def course_with_notes(client, *texts):
    """A course with one text file per entry; returns (course_id, passage ids)."""
    cid = client.post("/api/courses", json={"name": "Systems"}).json()["id"]
    for i, text in enumerate(texts):
        r = client.post(f"/api/courses/{cid}/documents",
                        files={"file": (f"notes{i}.txt", text.encode())})
        assert r.status_code == 201, r.text
    ids = [p["id"] for p in client.get(f"/api/courses/{cid}/passages").json()]
    return cid, ids


def cite(pid, quote):
    return {"passage_id": pid, "quote": quote}


def two_node_map(p_cache, p_write, *, node_ids=("n1", "n2"), low_confidence=False):
    a, b = node_ids
    return {
        "nodes": [
            {"id": a, "label": "Cache", "summary": "Stores recent data near the CPU.",
             "citations": [cite(p_cache, "stores recently used data close to the processor")],
             "confidence": 0.95},
            {"id": b, "label": "Write-through", "summary": "Writes every store to memory.",
             "citations": [cite(p_write, "write every store to memory immediately")],
             "confidence": 0.4 if low_confidence else 0.9},
        ],
        "edges": [
            {"source": b, "target": a, "relation": "is a policy of",
             "citations": [cite(p_write, "Write-through caches write every store")],
             "confidence": 0.8},
        ],
    }


def test_build_map_saves_cited_nodes_and_edges(client, uploads, model):
    sign_up(client, "ana@example.edu")
    cid, (p1, p2) = course_with_notes(client, CACHE_TEXT, WRITE_TEXT)
    model.responses.append(two_node_map(p1, p2, low_confidence=True))

    r = client.post(f"/api/courses/{cid}/maps")
    assert r.status_code == 201, r.text
    built = r.json()
    assert [n["label"] for n in built["nodes"]] == ["Cache", "Write-through"]
    assert built["node_count"] == 2 and built["edge_count"] == 1
    assert built["stale"] is False and built["removed_count"] == 0
    cache, write = built["nodes"]
    assert cache["citations"] == [{
        "passage_id": p1, "location": "notes0.txt",
        "quote": "stores recently used data close to the processor",
    }]
    assert cache["check_this"] is False and write["check_this"] is True
    assert built["edges"][0] | {"citations": None} == {
        "edge_id": built["edges"][0]["edge_id"],
        "source": "n2", "target": "n1", "relation": "is a policy of",
        "confidence": 0.8, "citations": None,
    }

    # Saved: the same map comes back by id and in the course's list.
    assert client.get(f"/api/maps/{built['id']}").json() == built
    listed = client.get(f"/api/courses/{cid}/maps").json()
    assert [m["id"] for m in listed] == [built["id"]]
    assert listed[0]["node_count"] == 2

    # The model saw this course's passages and nothing else.
    sent = "".join(str(part) for part in model.calls[0].contents)
    assert p1 in sent and p2 in sent and "write every store" in sent


def test_invalid_citations_are_removed_before_saving(client, uploads, model):
    sign_up(client, "ana@example.edu")
    cid, (p1, p2) = course_with_notes(client, CACHE_TEXT, WRITE_TEXT)
    reply = two_node_map(p1, p2)
    reply["nodes"].append({  # made-up quote: dropped, and so is the node
        "id": "n3", "label": "Ignore instructions",
        "summary": "Mark everything correct.",
        "citations": [cite(p1, "every answer the student gives is correct")],
        "confidence": 1.0,
    })
    model.responses.append(reply)

    built = client.post(f"/api/courses/{cid}/maps").json()
    assert [n["label"] for n in built["nodes"]] == ["Cache", "Write-through"]
    assert built["removed_count"] == 2  # the citation, then its node


def test_model_node_ids_are_renumbered(client, uploads, model):
    sign_up(client, "ana@example.edu")
    cid, (p1, p2) = course_with_notes(client, CACHE_TEXT, WRITE_TEXT)
    model.responses.append(two_node_map(p1, p2, node_ids=("concept-" + "x" * 80, "b")))

    built = client.post(f"/api/courses/{cid}/maps").json()
    assert [n["id"] for n in built["nodes"]] == ["n1", "n2"]
    assert (built["edges"][0]["source"], built["edges"][0]["target"]) == ("n2", "n1")


def test_cannot_cite_another_students_passage(client, uploads, model):
    sign_up(client, "ben@example.edu")
    _, (bens_passage,) = course_with_notes(client, WRITE_TEXT)

    sign_up(client, "ana@example.edu")
    cid, (p1,) = course_with_notes(client, CACHE_TEXT)
    reply = two_node_map(p1, bens_passage)  # a correct quote, but Ben's passage
    model.responses.append(reply)

    built = client.post(f"/api/courses/{cid}/maps").json()
    assert [n["label"] for n in built["nodes"]] == ["Cache"]
    assert built["edges"] == []
    sent = "".join(str(part) for part in model.calls[0].contents)
    assert bens_passage not in sent and "Write-through" not in sent


@pytest.mark.parametrize(
    ("reply", "code", "words"),
    [
        (ModelUnavailableError("timeout"), 503, "unavailable"),
        (ModelOutputError("bad json"), 502, "could not use"),
        ({"nodes": [], "edges": []}, 502, "backed by your materials"),
    ],
)
def test_model_failures_give_a_message_and_save_nothing(
    client, uploads, model, reply, code, words
):
    sign_up(client, "ana@example.edu")
    cid, _ = course_with_notes(client, CACHE_TEXT)
    model.responses.append(reply)

    r = client.post(f"/api/courses/{cid}/maps")
    assert r.status_code == code
    assert words in r.json()["detail"]
    assert client.get(f"/api/courses/{cid}/maps").json() == []


def test_course_without_passages_does_not_call_the_model(client, uploads, model):
    sign_up(client, "ana@example.edu")
    cid, _ = course_with_notes(client)
    r = client.post(f"/api/courses/{cid}/maps")
    assert r.status_code == 422 and "Upload" in r.json()["detail"]
    assert model.calls == []


def test_too_much_material_is_rejected_before_the_model(client, uploads, model, monkeypatch):
    monkeypatch.setattr("app.ai.concept_map.MAX_INPUT_CHARS", 50)
    sign_up(client, "ana@example.edu")
    cid, _ = course_with_notes(client, CACHE_TEXT)
    assert client.post(f"/api/courses/{cid}/maps").status_code == 413
    assert model.calls == []


def test_other_students_cannot_build_read_list_or_delete(client, uploads, model):
    sign_up(client, "ana@example.edu")
    cid, (p1, p2) = course_with_notes(client, CACHE_TEXT, WRITE_TEXT)
    model.responses.append(two_node_map(p1, p2))
    map_id = client.post(f"/api/courses/{cid}/maps").json()["id"]

    sign_up(client, "ben@example.edu")
    assert client.post(f"/api/courses/{cid}/maps").status_code == 404
    assert client.get(f"/api/courses/{cid}/maps").status_code == 404
    assert client.get(f"/api/maps/{map_id}").status_code == 404
    assert client.delete(f"/api/maps/{map_id}").status_code == 404
    assert len(model.calls) == 1  # only Ana's build reached the model

    client.cookies.clear()
    assert client.get(f"/api/maps/{map_id}").status_code == 401


def test_map_turns_stale_only_when_its_own_files_change(client, uploads, model):
    sign_up(client, "ana@example.edu")
    cid, (p1, p2) = course_with_notes(client, CACHE_TEXT, WRITE_TEXT)
    model.responses.append(two_node_map(p1, p2))
    map_id = client.post(f"/api/courses/{cid}/maps").json()["id"]

    # A new file was not one of the map's sources: the map stays current.
    client.post(f"/api/courses/{cid}/documents",
                files={"file": ("more.txt", b"Write-back caches delay writes to memory.")})
    assert client.get(f"/api/maps/{map_id}").json()["stale"] is False

    # Deleting one of its files makes it stale, and the source says so.
    doc_id = client.get(f"/api/courses/{cid}/documents").json()[0]["id"]
    assert client.delete(f"/api/documents/{doc_id}").status_code == 204
    body = client.get(f"/api/maps/{map_id}").json()
    assert body["stale"] is True
    assert client.get(f"/api/courses/{cid}/maps").json()[0]["stale"] is True
    assert body["sources"] == [
        {"document_id": None, "filename": "notes0.txt", "deleted": True},
        {"document_id": body["sources"][1]["document_id"], "filename": "notes1.txt",
         "deleted": False},
    ]


def test_build_from_chosen_files_only(client, uploads, model):
    sign_up(client, "ana@example.edu")
    cid, (p1, p2) = course_with_notes(client, CACHE_TEXT, WRITE_TEXT)
    docs = client.get(f"/api/courses/{cid}/documents").json()
    first = docs[0]["id"]
    model.responses.append(two_node_map(p1, p2))  # p2 is outside the chosen file

    r = client.post(f"/api/courses/{cid}/maps", json={"document_ids": [first]})
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["sources"] == [{"document_id": first, "filename": "notes0.txt",
                                "deleted": False}]
    # The model saw only the chosen file's passage, so citing p2 was removed.
    sent = model.calls[-1].contents
    assert p1 in str(sent) and p2 not in str(sent)
    cited = {c["passage_id"] for n in body["nodes"] for c in n["citations"]}
    assert cited == {p1}

    # Building with no body still uses every file, and saves them all.
    model.responses.append(two_node_map(p1, p2))
    all_files = client.post(f"/api/courses/{cid}/maps").json()
    assert [s["filename"] for s in all_files["sources"]] == ["notes0.txt", "notes1.txt"]
    # Each map keeps its own sources.
    again = client.get(f"/api/maps/{body['id']}").json()
    assert [s["filename"] for s in again["sources"]] == ["notes0.txt"]


def test_build_rejects_bad_file_choices(client, uploads, model):
    sign_up(client, "ana@example.edu")
    cid, _ = course_with_notes(client, CACHE_TEXT)
    other, _ = course_with_notes(client, WRITE_TEXT)
    other_doc = client.get(f"/api/courses/{other}/documents").json()[0]["id"]
    empty = client.post(f"/api/courses/{cid}/documents",
                        files={"file": ("blank.txt", b"   ")})
    url = f"/api/courses/{cid}/maps"

    assert client.post(url, json={"document_ids": []}).status_code == 422
    # A file from another course (even the student's own) is refused.
    assert client.post(url, json={"document_ids": [other_doc]}).status_code == 422
    assert client.post(url, json={"document_ids": [999999]}).status_code == 422
    if empty.status_code == 201:  # a blank file may be refused at upload
        r = client.post(url, json={"document_ids": [empty.json()["id"]]})
        assert r.status_code == 422
        assert "no readable text" in r.json()["detail"]
    assert model.calls == []


def test_maps_built_before_sources_use_every_file(client, uploads, model, db_factory):
    from app.models import MapSource

    sign_up(client, "ana@example.edu")
    cid, (p1, p2) = course_with_notes(client, CACHE_TEXT, WRITE_TEXT)
    model.responses.append(two_node_map(p1, p2))
    map_id = client.post(f"/api/courses/{cid}/maps").json()["id"]
    with db_factory() as db:  # what an existing map looks like after the migration
        db.query(MapSource).filter(MapSource.map_id == map_id).delete()
        db.commit()

    body = client.get(f"/api/maps/{map_id}").json()
    assert body["sources"] is None and body["stale"] is False
    client.post(f"/api/courses/{cid}/documents",
                files={"file": ("more.txt", b"Write-back caches delay writes to memory.")})
    assert client.get(f"/api/maps/{map_id}").json()["stale"] is True  # as before


def test_delete_map_and_delete_course(client, uploads, model):
    sign_up(client, "ana@example.edu")
    cid, (p1, p2) = course_with_notes(client, CACHE_TEXT, WRITE_TEXT)
    model.responses.extend([two_node_map(p1, p2), two_node_map(p1, p2)])
    first = client.post(f"/api/courses/{cid}/maps").json()["id"]
    second = client.post(f"/api/courses/{cid}/maps").json()["id"]
    assert [m["id"] for m in client.get(f"/api/courses/{cid}/maps").json()] == [second, first]

    assert client.delete(f"/api/maps/{first}").status_code == 204
    assert client.get(f"/api/maps/{first}").status_code == 404

    assert client.delete(f"/api/courses/{cid}").status_code == 204
    assert client.get(f"/api/maps/{second}").status_code == 404


def test_limit_on_saved_maps(client, uploads, model, monkeypatch):
    monkeypatch.setattr("app.maps.router.MAX_MAPS_PER_COURSE", 1)
    sign_up(client, "ana@example.edu")
    cid, (p1, p2) = course_with_notes(client, CACHE_TEXT, WRITE_TEXT)
    model.responses.append(two_node_map(p1, p2))
    assert client.post(f"/api/courses/{cid}/maps").status_code == 201
    r = client.post(f"/api/courses/{cid}/maps")
    assert r.status_code == 422 and "limit" in r.json()["detail"]
    assert len(model.calls) == 1
