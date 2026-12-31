"""Re-checking "not covered" flags after a re-upload: which concepts are
checked again, on which map, and the guards around it."""

import pytest

from app.ai import MockModelClient, ModelUnavailableError
from app.explain import recheck as recheck_module
from app.explain.router import compare_limiter
from app.main import app
from app.maps.router import model_client
from tests.test_maps import (
    CACHE_TEXT,
    WRITE_TEXT,
    cite,
    course_with_notes,
    sign_up,
    two_node_map,
)

CACHE_QUOTE = "stores recently used data close to the processor"
WRITE_QUOTE = "write every store to memory immediately"
EXPLANATION = (
    "A cache stores recently used data close to the processor. "
    "Write-through only writes to the cache and updates memory later."
)
WRONG_WORDS = "Write-through only writes to the cache and updates memory later"


@pytest.fixture
def uploads(tmp_path, monkeypatch):
    monkeypatch.setenv("UPLOAD_DIR", str(tmp_path))
    return tmp_path


@pytest.fixture
def model(client):
    mock = MockModelClient()
    app.dependency_overrides[model_client] = lambda: mock
    compare_limiter._failures.clear()
    return mock


def flag(node_id, status, citation=None, student_quote=None):
    return {"node_id": node_id, "status": status, "reason": f"{node_id} is {status}.",
            "citation": citation, "student_quote": student_quote, "confidence": 0.9}


def green(p_cache, node="n1"):
    return flag(node, "correct", cite(p_cache, CACHE_QUOTE), "A cache stores recently used data")


def not_covered(node="n2"):
    return flag(node, "not_covered")


def red(p_write, node="n2"):
    return flag(node, "incorrect", cite(p_write, WRITE_QUOTE), WRONG_WORDS)


def setup(client, model, email="ana@example.edu"):
    """A student with a two-node map (n1 Cache, n2 Write-through)."""
    sign_up(client, email)
    cid, (p_cache, p_write) = course_with_notes(client, CACHE_TEXT, WRITE_TEXT)
    map_id = build(client, model, cid, p_cache, p_write)
    return cid, map_id, p_cache, p_write


def build(client, model, cid, p_cache, p_write, **kwargs):
    model.responses.append(two_node_map(p_cache, p_write, **kwargs))
    r = client.post(f"/api/courses/{cid}/maps")
    assert r.status_code == 201, r.text
    return r.json()["id"]


def compare(client, model, map_id, *flags, topic=("n1", "n2")):
    model.responses.append({"flags": list(flags)})
    r = client.post(f"/api/maps/{map_id}/explanations",
                    json={"topic": list(topic), "text": EXPLANATION})
    assert r.status_code == 201, r.text
    return r.json()


def reupload(client, model, cid, p_cache, p_write, **kwargs):
    """Upload one more file and rebuild the map."""
    r = client.post(f"/api/courses/{cid}/documents",
                    files={"file": ("week6.txt", b"Write-back caches delay the write.")})
    assert r.status_code == 201, r.text
    return build(client, model, cid, p_cache, p_write, **kwargs)


def recheck(client, cid, status=200):
    r = client.post(f"/api/courses/{cid}/recheck")
    assert r.status_code == status, r.text
    return r.json()


def test_not_covered_concept_is_checked_again_on_the_new_map(client, uploads, model):
    cid, map_id, p_cache, p_write = setup(client, model)
    old = compare(client, model, map_id, green(p_cache), not_covered())
    new_map = reupload(client, model, cid, p_cache, p_write)

    model.responses.append({"flags": [red(p_write)]})
    data = recheck(client, cid)
    assert (data["map_id"], data["concept_count"], data["skipped_count"],
            data["remaining_count"]) == (new_map, 1, 0, 0)
    (summary,) = data["explanations"]
    assert summary["topic"] == ["n2"]  # only the not-covered concept
    assert summary["counts"]["incorrect"] == 1

    saved = client.get(f"/api/explanations/{summary['id']}").json()
    assert saved["text"] == old["text"]  # the student's own words, compared again
    assert saved["map_id"] == new_map

    # The red flag now shows in the notebook.
    (item,) = client.get(f"/api/courses/{cid}/notebook").json()["open"]
    assert (item["label"], item["color"]) == ("Write-through", "red")


def test_nothing_to_recheck_makes_no_model_call(client, uploads, model):
    cid, map_id, p_cache, p_write = setup(client, model)
    compare(client, model, map_id, green(p_cache), red(p_write))  # both judged
    reupload(client, model, cid, p_cache, p_write)
    calls = len(model.calls)
    data = recheck(client, cid)
    assert (data["concept_count"], data["explanations"]) == (0, [])
    assert len(model.calls) == calls


def test_not_covered_on_the_newest_map_is_not_rechecked(client, uploads, model):
    # Same materials as when it was judged: checking again would change nothing.
    cid, map_id, p_cache, _ = setup(client, model)
    compare(client, model, map_id, green(p_cache), not_covered())
    calls = len(model.calls)
    assert recheck(client, cid)["concept_count"] == 0
    assert len(model.calls) == calls


def test_a_later_judgement_wins_over_an_earlier_not_covered(client, uploads, model):
    cid, map_id, p_cache, p_write = setup(client, model)
    compare(client, model, map_id, not_covered(), topic=("n2",))
    compare(client, model, map_id, red(p_write), topic=("n2",))
    reupload(client, model, cid, p_cache, p_write)
    assert recheck(client, cid)["concept_count"] == 0


def test_concepts_not_on_the_newest_map_are_skipped(client, uploads, model):
    cid, map_id, p_cache, p_write = setup(client, model)
    compare(client, model, map_id, green(p_cache), not_covered())
    # Rebuild with Cache only: Write-through has no node to check against.
    r = client.post(f"/api/courses/{cid}/documents",
                    files={"file": ("week6.txt", b"Write-back caches delay the write.")})
    assert r.status_code == 201, r.text
    one_node = two_node_map(p_cache, p_write)
    one_node["nodes"] = one_node["nodes"][:1]
    one_node["edges"] = []
    model.responses.append(one_node)
    assert client.post(f"/api/courses/{cid}/maps").status_code == 201

    data = recheck(client, cid)
    assert (data["concept_count"], data["skipped_count"], data["explanations"]) == (0, 1, [])


def test_at_most_max_rechecks_per_request(client, uploads, model, monkeypatch):
    monkeypatch.setattr(recheck_module, "MAX_RECHECKS", 1)
    cid, map_id, p_cache, p_write = setup(client, model)
    compare(client, model, map_id, not_covered("n1"), topic=("n1",))
    compare(client, model, map_id, not_covered("n2"), topic=("n2",))
    reupload(client, model, cid, p_cache, p_write)

    model.responses.append({"flags": [red(p_write)]})
    data = recheck(client, cid)
    assert (data["concept_count"], data["remaining_count"]) == (1, 1)
    assert data["explanations"][0]["topic"] == ["n2"]  # newest source first

    model.responses.append({"flags": [green(p_cache)]})
    data = recheck(client, cid)
    assert (data["concept_count"], data["remaining_count"]) == (1, 0)
    assert data["explanations"][0]["topic"] == ["n1"]


def test_stale_map_or_no_map_is_409(client, uploads, model):
    sign_up(client, "ana@example.edu")
    cid, (p_cache, p_write) = course_with_notes(client, CACHE_TEXT, WRITE_TEXT)
    assert "Build a map" in recheck(client, cid, 409)["detail"]

    build(client, model, cid, p_cache, p_write)
    # A file the map was not built from does not make it stale...
    r = client.post(f"/api/courses/{cid}/documents",
                    files={"file": ("week6.txt", b"Write-back caches delay the write.")})
    assert r.status_code == 201, r.text
    recheck(client, cid, 200)
    # ...but deleting one of its own files does.
    doc_id = client.get(f"/api/courses/{cid}/documents").json()[0]["id"]
    assert client.delete(f"/api/documents/{doc_id}").status_code == 204
    assert "Rebuild the map" in recheck(client, cid, 409)["detail"]


def test_model_outage_is_503(client, uploads, model):
    cid, map_id, p_cache, p_write = setup(client, model)
    compare(client, model, map_id, green(p_cache), not_covered())
    reupload(client, model, cid, p_cache, p_write)
    model.responses.extend([ModelUnavailableError("down"), ModelUnavailableError("down")])
    assert "could not reach the AI" in recheck(client, cid, 503)["detail"]


def test_other_students_course_is_404(client, uploads, model):
    cid, *_ = setup(client, model)
    sign_up(client, "bo@example.edu")
    assert client.post(f"/api/courses/{cid}/recheck").status_code == 404


def test_signed_out_is_401(client):
    assert client.post("/api/courses/1/recheck").status_code == 401


def test_disputed_not_covered_is_excluded_without_a_model_call(client, uploads, model):
    cid, map_id, p_cache, p_write = setup(client, model)
    saved = compare(client, model, map_id, not_covered(), topic=("n2",))
    reupload(client, model, cid, p_cache, p_write)
    calls = len(model.calls)
    assert client.post(f"/api/flags/{saved['flags'][0]['id']}/dispute").status_code == 200
    data = recheck(client, cid)
    assert data["concept_count"] == 0 and data["explanations"] == []
    assert len(model.calls) == calls


def test_dispute_can_reveal_an_earlier_not_covered_for_explicit_recheck(client, uploads, model):
    cid, map_id, p_cache, p_write = setup(client, model)
    compare(client, model, map_id, not_covered(), topic=("n2",))
    latest = compare(client, model, map_id, red(p_write), topic=("n2",))
    reupload(client, model, cid, p_cache, p_write)
    calls = len(model.calls)
    assert client.post(f"/api/flags/{latest['flags'][0]['id']}/dispute").status_code == 200
    assert len(model.calls) == calls
    model.responses.append({"flags": [red(p_write)]})
    assert recheck(client, cid)["concept_count"] == 1
    assert len(model.calls) == calls + 1
