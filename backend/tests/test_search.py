"""Embeddings and retrieval: embed on upload, ranking, owner scoping, outages."""

from types import SimpleNamespace

import pytest
from google.genai import errors as genai_errors

from app.ai.client import ModelError, ModelUnavailableError
from app.ai.embeddings import (
    EmbeddingSettings,
    GeminiEmbeddingClient,
    MockEmbeddingClient,
    hashed_bag_of_words,
)
from app.models import Passage
from app.search import embed_missing, retrieve_passages, search_passages
from app.search.service import cosine
from tests.fixtures import make_pdf
from tests.test_uploads import new_course, sign_up, upload

# One page per topic, so each topic is its own passage.
PAGES = [
    "Write-back caches mark a dirty bit and update memory only on eviction.",
    "Photosynthesis turns light energy into chemical energy in chloroplasts.",
    "TCP uses a three-way handshake with SYN, SYN-ACK and ACK segments.",
]


@pytest.fixture
def uploads(tmp_path, monkeypatch):
    monkeypatch.setenv("UPLOAD_DIR", str(tmp_path))
    return tmp_path


def course_with_notes(client, email="ana@example.edu"):
    sign_up(client, email)
    cid = new_course(client)
    r = upload(client, cid, "notes.pdf", make_pdf(PAGES))
    assert r.status_code == 201, r.text
    assert r.json()["passage_count"] == 3
    return cid


# --- Through the API -------------------------------------------------------


def test_upload_embeds_every_passage(client, uploads, embedder, db_factory):
    course_with_notes(client)
    assert len(embedder.calls) == 1 and len(embedder.calls[0]) == 3
    with db_factory() as db:
        assert all(p.embedding for p in db.query(Passage))


def test_search_ranks_the_matching_passage_first(client, uploads):
    cid = course_with_notes(client)
    r = client.get(f"/api/courses/{cid}/search", params={"q": "dirty bit write-back eviction"})
    assert r.status_code == 200
    body = r.json()
    assert body["mode"] == "semantic"
    top = body["results"][0]
    assert "Write-back" in top["text"] and top["id"].startswith("p")
    assert top["location"] == "notes.pdf, page 1"
    assert body["results"][0]["score"] > body["results"][1]["score"]


def test_k_limits_results_and_is_validated(client, uploads):
    cid = course_with_notes(client)
    r = client.get(f"/api/courses/{cid}/search", params={"q": "energy", "k": 1})
    assert len(r.json()["results"]) == 1
    assert client.get(f"/api/courses/{cid}/search", params={"q": "x", "k": 0}).status_code == 422
    assert client.get(f"/api/courses/{cid}/search", params={"q": "x", "k": 99}).status_code == 422
    assert client.get(f"/api/courses/{cid}/search", params={"q": ""}).status_code == 422


def test_cannot_search_another_users_course(client, uploads):
    cid = course_with_notes(client, "ana@example.edu")
    sign_up(client, "ben@example.edu")
    r = client.get(f"/api/courses/{cid}/search", params={"q": "photosynthesis"})
    assert r.status_code == 404
    assert "photosynthesis" not in r.text.lower()


def test_search_requires_sign_in(client, uploads):
    cid = course_with_notes(client)
    client.cookies.clear()
    assert client.get(f"/api/courses/{cid}/search", params={"q": "tcp"}).status_code == 401


def test_upload_survives_an_embedding_outage(client, uploads, embedder, db_factory):
    embedder.fail_with = ModelUnavailableError("Could not reach the embedding model.")
    cid = course_with_notes(client)  # still 201
    with db_factory() as db:
        assert all(not p.embedding for p in db.query(Passage))

    # While the model is down, search falls back to keywords.
    r = client.get(f"/api/courses/{cid}/search", params={"q": "TCP handshake"})
    assert r.json()["mode"] == "keyword"
    assert "handshake" in r.json()["results"][0]["text"]

    # Once it is back, the next search fills the missing vectors.
    embedder.fail_with = None
    r = client.get(f"/api/courses/{cid}/search", params={"q": "TCP handshake"})
    assert r.json()["mode"] == "semantic"
    with db_factory() as db:
        assert all(p.embedding for p in db.query(Passage))


def test_error_text_never_echoes_the_query(client, uploads):
    cid = course_with_notes(client)
    attack = "<script>alert(1)</script>" * 30  # over 500 characters
    r = client.get(f"/api/courses/{cid}/search", params={"q": attack})
    assert r.status_code == 422
    assert "<script>" not in r.text


# --- Service functions -----------------------------------------------------


def test_retrieve_passages_is_scoped_to_the_user(client, uploads, embedder, db_factory):
    cid_ana = course_with_notes(client, "ana@example.edu")
    course_with_notes(client, "ben@example.edu")
    with db_factory() as db:
        ana_id = db.query(Passage).filter(Passage.course_id == cid_ana).first().user_id
        got = retrieve_passages(db, embedder, ana_id, cid_ana, "chloroplasts light", k=20)
        owners = {db.get(Passage, int(pid[1:])).user_id for pid in got}
    assert owners == {ana_id} and len(got) == 3
    assert next(iter(got.values())).startswith("Photosynthesis")


def test_vectors_from_another_model_are_replaced(client, uploads, db_factory):
    cid = course_with_notes(client)
    with db_factory() as db:
        user_id = db.query(Passage).first().user_id
        # Pretend these were made by a model with a different size.
        for p in db.query(Passage):
            p.embedding = [1.0, 0.0]
        db.commit()
        result = search_passages(db, MockEmbeddingClient(), user_id, cid, "TCP")
        # Old 2-number vectors are skipped, not compared.
        assert result.hits == []
        # embed_missing does not treat them as missing; clearing them does.
        for p in db.query(Passage):
            p.embedding = None
        db.commit()
        assert embed_missing(db, MockEmbeddingClient(), user_id, course_id=cid) == 3


def test_mock_vectors_reward_shared_words():
    a = hashed_bag_of_words("cache write back dirty bit")
    b = hashed_bag_of_words("dirty bit in a write back cache")
    c = hashed_bag_of_words("photosynthesis in chloroplasts")
    assert cosine(a, b) > cosine(a, c)
    assert hashed_bag_of_words("!!!") == [0.0] * 256


# --- Vertex AI client (fake SDK, no network) -------------------------------


class FakeModels:
    def __init__(self, replies):
        self.replies = list(replies)
        self.calls = []

    def embed_content(self, *, model, contents, config):
        self.calls.append((model, list(contents), config.task_type))
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply


def vectors(n, dims=3):
    return SimpleNamespace(embeddings=[SimpleNamespace(values=[0.1] * dims) for _ in range(n)])


def gemini(replies, batch_size=20):
    fake = SimpleNamespace(models=FakeModels(replies))
    settings = EmbeddingSettings(batch_size=batch_size)
    return GeminiEmbeddingClient(settings, genai_client=fake, sleep=lambda _: None), fake.models


def test_gemini_client_batches_and_sets_task_type():
    client, models = gemini([vectors(2), vectors(1)], batch_size=2)
    out = client.embed(["a", "b", "c"], task="document")
    assert len(out) == 3
    assert [len(c[1]) for c in models.calls] == [2, 1]
    assert {c[2] for c in models.calls} == {"RETRIEVAL_DOCUMENT"}
    assert models.calls[0][0] == "text-embedding-005"


def test_gemini_client_retries_once_then_gives_up():
    server_error = genai_errors.ServerError(503, {"error": {"message": "busy"}})
    client, models = gemini([server_error, vectors(1)])
    assert len(client.embed(["q"], task="query")) == 1
    assert models.calls[0][2] == "RETRIEVAL_QUERY"

    client, _ = gemini([server_error, server_error])
    with pytest.raises(ModelUnavailableError):
        client.embed(["q"], task="query")


def test_gemini_client_does_not_retry_a_bad_request():
    bad = genai_errors.ClientError(400, {"error": {"message": "secret project details"}})
    client, models = gemini([bad])
    with pytest.raises(ModelError) as info:
        client.embed(["q"], task="query")
    assert len(models.calls) == 1
    assert "secret" not in str(info.value)


def test_gemini_client_rejects_a_short_reply():
    client, _ = gemini([vectors(1)])
    with pytest.raises(ModelError):
        client.embed(["a", "b"], task="document")
