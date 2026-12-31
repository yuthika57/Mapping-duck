"""Edge cases around comparing explanations that the main tests skip.

Covers retrieval failing during compare and follow-up, topics with unknown
or repeated concepts, maps whose files are gone, the per-student compare
limit, follow-up model failures, the recheck guards, a share created twice
at the same moment, and the embedding settings and factory.
"""

from types import SimpleNamespace

import pytest
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.ai import MockModelClient, ModelError, ModelUnavailableError
from app.ai import embeddings as embeddings_module
from app.ai.embeddings import (
    EmbeddingSettings,
    GeminiEmbeddingClient,
    MockEmbeddingClient,
    get_embedding_client,
)
from app.auth.ratelimit import model_quota
from app.explain import recheck as recheck_module
from app.explain.router import COMPARES_PER_WINDOW, compare_limiter, stored_follow_up
from app.main import app
from app.maps.router import model_client
from app.models import Explanation, MapShare
from tests.test_maps import (
    CACHE_TEXT,
    WRITE_TEXT,
    cite,
    course_with_notes,
    sign_up,
    two_node_map,
)

CACHE_QUOTE = "stores recently used data close to the processor"
TEXT = "A cache stores recently used data close to the processor."
LIMIT_MESSAGE = (
    "You have checked a lot of explanations in a short time. "
    "Take a break and try again in a few minutes."
)


@pytest.fixture
def uploads(tmp_path, monkeypatch):
    monkeypatch.setenv("UPLOAD_DIR", str(tmp_path))


@pytest.fixture
def model(client):
    mock = MockModelClient()
    app.dependency_overrides[model_client] = lambda: mock
    compare_limiter._failures.clear()
    yield mock
    compare_limiter._failures.clear()


def green(p_cache):
    return {
        "node_id": "n1",
        "status": "correct",
        "reason": "Matches the notes.",
        "citation": cite(p_cache, CACHE_QUOTE),
        "student_quote": "A cache stores recently used data",
        "confidence": 0.9,
    }


def not_covered(node="n2"):
    return {
        "node_id": node,
        "status": "not_covered",
        "reason": "Not in the notes.",
        "citation": None,
        "student_quote": None,
        "confidence": 0.9,
    }


def setup(client, model, email="ana@example.edu"):
    """A student with a two-node map (n1 Cache, n2 Write-through)."""
    sign_up(client, email)
    cid, (p_cache, p_write) = course_with_notes(client, CACHE_TEXT, WRITE_TEXT)
    model.responses.append(two_node_map(p_cache, p_write))
    response = client.post(f"/api/courses/{cid}/maps")
    assert response.status_code == 201, response.text
    return cid, response.json()["id"], p_cache, p_write


def explain(client, map_id, topic=("n1",), text=TEXT, **extra):
    return client.post(
        f"/api/maps/{map_id}/explanations",
        json={"topic": list(topic), "text": text, **extra},
    )


def follow_up(client, map_id, topic=("n1",), text=TEXT):
    return client.post(
        f"/api/maps/{map_id}/follow-up", json={"topic": list(topic), "text": text}
    )


def fill_limit(user_id):
    for _ in range(COMPARES_PER_WINDOW):
        compare_limiter.record_failure(f"user:{user_id}")


def owner_id(db_factory):
    from app.models import User

    with db_factory() as db:
        return db.scalar(select(User.id))


def delete_all_files(client, cid):
    for document in client.get(f"/api/courses/{cid}/documents").json():
        assert client.delete(f"/api/documents/{document['id']}").status_code == 204


# --- Compare -------------------------------------------------------------------


def test_compare_still_works_when_retrieval_fails(client, uploads, model, embedder):
    _, map_id, p_cache, _ = setup(client, model)
    embedder.fail_with = RuntimeError("vector store down")
    model.responses.append({"flags": [green(p_cache)]})
    response = explain(client, map_id)
    assert response.status_code == 201, response.text
    assert [f["status"] for f in response.json()["flags"]] == ["correct"]


def test_compare_drops_unknown_concepts_and_repeats(client, uploads, model):
    _, map_id, p_cache, _ = setup(client, model)
    model.responses.append({"flags": [green(p_cache)]})
    response = explain(client, map_id, topic=("n9", "n1", "n1", "zz"))
    assert response.status_code == 201
    assert response.json()["topic"] == ["n1"]


def test_compare_with_only_unknown_concepts_is_422_without_a_model_call(
    client, uploads, model
):
    _, map_id, *_ = setup(client, model)
    calls = len(model.calls)
    response = explain(client, map_id, topic=("n8", "n9"))
    assert response.status_code == 422
    assert (
        response.json()["detail"]
        == "Choose at least one concept from this map to explain."
    )
    assert len(model.calls) == calls


def test_compare_on_a_map_whose_files_are_gone_is_422(client, uploads, model):
    cid, map_id, *_ = setup(client, model)
    delete_all_files(client, cid)
    response = explain(client, map_id)
    assert response.status_code == 422
    assert "files this map was built from are gone" in response.json()["detail"]


def test_compare_over_the_limit_is_429_without_a_model_call(
    client, uploads, model, db_factory
):
    _, map_id, *_ = setup(client, model)
    user_id = owner_id(db_factory)
    fill_limit(user_id)
    calls = len(model.calls)
    response = explain(client, map_id)
    assert response.status_code == 429
    assert response.json()["detail"] == LIMIT_MESSAGE
    assert len(model.calls) == calls


def test_compare_model_errors_keep_nothing(client, uploads, model, db_factory):
    _, map_id, *_ = setup(client, model)
    model.responses.extend(
        [ModelUnavailableError("down"), ModelUnavailableError("down")]
    )
    outage = explain(client, map_id)
    assert outage.status_code == 503
    assert "Your text is still here" in outage.json()["detail"]
    with db_factory() as db:
        assert db.scalars(select(Explanation)).first() is None


def test_compare_text_is_saved_trimmed(client, uploads, model):
    _, map_id, p_cache, _ = setup(client, model)
    model.responses.append({"flags": [green(p_cache)]})
    response = explain(client, map_id, text=f"  \n{TEXT}   ")
    assert response.json()["text"] == TEXT


def test_a_blank_follow_up_answer_is_ignored(client, uploads, model):
    _, map_id, p_cache, _ = setup(client, model)
    model.responses.append({"flags": [green(p_cache)]})
    response = explain(
        client,
        map_id,
        follow_up={"question": "What does a cache store?", "answer": "   "},
    )
    assert response.status_code == 201
    assert response.json()["follow_up"] is None


def test_explanations_of_another_student_are_hidden(client, uploads, model):
    _, map_id, p_cache, _ = setup(client, model)
    model.responses.append({"flags": [green(p_cache)]})
    explanation_id = explain(client, map_id).json()["id"]
    sign_up(client, "bo@example.edu")
    assert client.get(f"/api/explanations/{explanation_id}").status_code == 404
    assert client.get(f"/api/maps/{map_id}/explanations").status_code == 404


def test_explanation_list_is_newest_first(client, uploads, model):
    _, map_id, p_cache, _ = setup(client, model)
    ids = []
    for _ in range(3):
        model.responses.append({"flags": [green(p_cache)]})
        ids.append(explain(client, map_id).json()["id"])
    listed = [
        item["id"] for item in client.get(f"/api/maps/{map_id}/explanations").json()
    ]
    assert listed == list(reversed(ids))


def test_unknown_explanation_is_404(client, uploads, model):
    setup(client, model)
    assert client.get("/api/explanations/987").status_code == 404


# --- Follow-up question -----------------------------------------------------------


def test_follow_up_with_only_unknown_concepts_is_422(client, uploads, model):
    _, map_id, *_ = setup(client, model)
    response = follow_up(client, map_id, topic=("n7",))
    assert response.status_code == 422


def test_follow_up_on_a_map_whose_files_are_gone_is_422(client, uploads, model):
    cid, map_id, *_ = setup(client, model)
    delete_all_files(client, cid)
    assert follow_up(client, map_id).status_code == 422


def test_follow_up_over_the_limit_quietly_asks_nothing(
    client, uploads, model, db_factory
):
    _, map_id, *_ = setup(client, model)
    fill_limit(owner_id(db_factory))
    calls = len(model.calls)
    response = follow_up(client, map_id)
    assert response.status_code == 200
    assert response.json() == {"question": None, "node_id": None, "label": None}
    assert len(model.calls) == calls


@pytest.mark.parametrize(
    "error", [ModelUnavailableError("down"), ModelError("bad json")]
)
def test_follow_up_model_failure_quietly_asks_nothing(client, uploads, model, error):
    _, map_id, *_ = setup(client, model)
    model.responses.extend([error, error])
    response = follow_up(client, map_id)
    assert response.status_code == 200
    assert response.json()["question"] is None


def test_follow_up_still_works_when_retrieval_fails(client, uploads, model, embedder):
    _, map_id, *_ = setup(client, model)
    embedder.fail_with = RuntimeError("vector store down")
    model.responses.append({"question": None, "node_id": None})
    response = follow_up(client, map_id)
    assert response.status_code == 200
    assert response.json()["question"] is None


def test_follow_up_counts_toward_the_compare_limit(client, uploads, model, db_factory):
    _, map_id, *_ = setup(client, model)
    model.responses.append({"question": None, "node_id": None})
    follow_up(client, map_id)
    assert len(compare_limiter._failures[f"user:{owner_id(db_factory)}"]) == 1


@pytest.mark.parametrize(
    ("question", "answer", "kept"),
    [
        ("What does a cache store?", "Recent data.", True),
        ("What does a cache store?", None, False),
        (None, "Recent data.", False),
        ("", "Recent data.", False),
        ("What does a cache store?", "", False),
    ],
)
def test_stored_follow_up_needs_both_parts(question, answer, kept):
    record = SimpleNamespace(follow_up_question=question, follow_up_answer=answer)
    result = stored_follow_up(record)
    if kept:
        assert (result.question, result.answer) == (question, answer)
    else:
        assert result is None


# --- Recheck ---------------------------------------------------------------------


def ready_for_recheck(client, model):
    """A not-covered flag on an old map and a newer map from more files."""
    cid, map_id, p_cache, p_write = setup(client, model)
    model.responses.append({"flags": [green(p_cache), not_covered()]})
    assert explain(client, map_id, topic=("n1", "n2")).status_code == 201
    upload = client.post(
        f"/api/courses/{cid}/documents",
        files={"file": ("week6.txt", b"Write-back caches delay the write.")},
    )
    assert upload.status_code == 201, upload.text
    model.responses.append(two_node_map(p_cache, p_write))
    assert client.post(f"/api/courses/{cid}/maps").status_code == 201
    return cid


def test_recheck_over_the_limit_is_429(client, uploads, model, db_factory):
    cid = ready_for_recheck(client, model)
    fill_limit(owner_id(db_factory))
    calls = len(model.calls)
    response = client.post(f"/api/courses/{cid}/recheck")
    assert response.status_code == 429
    assert response.json()["detail"] == LIMIT_MESSAGE
    assert len(model.calls) == calls


def test_recheck_skips_an_explanation_it_cannot_send_and_refunds(
    client,
    uploads,
    model,
    monkeypatch,
    db_factory,
):
    cid = ready_for_recheck(client, model)
    user_id = owner_id(db_factory)

    def too_long(*_args, **_kwargs):
        raise ValueError("Your explanation is too long.")

    monkeypatch.setattr(recheck_module, "compare_explanation", too_long)
    refunds = []
    real_refund = model_quota.refund

    def counting_refund(uid, cost):
        refunds.append((uid, cost))
        real_refund(uid, cost)

    monkeypatch.setattr(model_quota, "refund", counting_refund)
    response = client.post(f"/api/courses/{cid}/recheck")
    assert response.status_code == 200, response.text
    assert response.json()["explanations"] == []
    assert [uid for uid, _ in refunds] == [user_id]


def test_recheck_unreadable_model_answer_is_502(client, uploads, model):
    cid = ready_for_recheck(client, model)
    model.responses.extend([ModelError("bad json"), ModelError("bad json")])
    response = client.post(f"/api/courses/{cid}/recheck")
    assert response.status_code == 502
    assert (
        response.json()["detail"]
        == "The AI gave an answer we could not check. Try the check again."
    )


def test_recheck_for_a_missing_course_is_404(client, uploads, model):
    setup(client, model)
    assert client.post("/api/courses/4321/recheck").status_code == 404


# --- Sharing the same map twice at once ---------------------------------------


def test_a_share_created_twice_at_once_returns_the_existing_one(
    client,
    uploads,
    model,
    db_factory,
    monkeypatch,
):
    _, map_id, *_ = setup(client, model)
    real_commit = Session.commit
    state = {"raced": False}

    def racing_commit(session):
        pending = [item for item in session.new if isinstance(item, MapShare)]
        if pending and not state["raced"]:
            state["raced"] = True
            share = pending[0]
            # Another request saves the same share first.
            with db_factory() as other:
                other.add(
                    MapShare(
                        map_id=share.map_id,
                        owner_id=share.owner_id,
                        viewer_email=share.viewer_email,
                    )
                )
                real_commit(other)
            raise IntegrityError("INSERT", {}, Exception("duplicate share"))
        return real_commit(session)

    monkeypatch.setattr(Session, "commit", racing_commit)
    response = client.post(
        f"/api/maps/{map_id}/shares", json={"email": "bo@example.edu"}
    )
    assert response.status_code == 200, response.text
    assert response.json()["email"] == "bo@example.edu"
    with db_factory() as db:
        assert len(list(db.scalars(select(MapShare)))) == 1


# --- Embedding settings and factory ---------------------------------------------


@pytest.fixture
def fresh_factory():
    get_embedding_client.cache_clear()
    yield
    get_embedding_client.cache_clear()


def test_settings_default_to_gemini_values(monkeypatch):
    for name in (
        "MODEL_PROVIDER",
        "GOOGLE_CLOUD_PROJECT",
        "EMBEDDING_LOCATION",
        "EMBEDDING_MODEL",
        "MODEL_TIMEOUT_SECONDS",
    ):
        monkeypatch.delenv(name, raising=False)
    settings = EmbeddingSettings.from_env()
    assert settings == EmbeddingSettings()
    assert (settings.provider, settings.project, settings.location, settings.model) == (
        "gemini",
        None,
        "us-central1",
        "text-embedding-005",
    )


def test_settings_read_and_clean_the_environment(monkeypatch):
    monkeypatch.setenv("MODEL_PROVIDER", "  MOCK ")
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "duck-project")
    monkeypatch.setenv("EMBEDDING_LOCATION", "europe-west4")
    monkeypatch.setenv("EMBEDDING_MODEL", "text-embedding-006")
    monkeypatch.setenv("MODEL_TIMEOUT_SECONDS", "12.5")
    settings = EmbeddingSettings.from_env()
    assert settings.provider == "mock"
    assert settings.project == "duck-project"
    assert settings.location == "europe-west4"
    assert settings.model == "text-embedding-006"
    assert settings.timeout_seconds == 12.5


def test_empty_settings_fall_back_to_defaults(monkeypatch):
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "")
    monkeypatch.setenv("EMBEDDING_LOCATION", "")
    monkeypatch.setenv("EMBEDDING_MODEL", "")
    settings = EmbeddingSettings.from_env()
    assert settings.project is None
    assert settings.location == "us-central1"
    assert settings.model == "text-embedding-005"


def test_factory_gives_the_mock_client_and_reuses_it(monkeypatch, fresh_factory):
    monkeypatch.setenv("MODEL_PROVIDER", "mock")
    first = get_embedding_client()
    assert isinstance(first, MockEmbeddingClient)
    assert get_embedding_client() is first


def test_factory_builds_the_gemini_client_from_settings(monkeypatch, fresh_factory):
    monkeypatch.setenv("MODEL_PROVIDER", "gemini")
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "duck-project")
    made = {}

    def fake_client(**kwargs):
        made.update(kwargs)
        return SimpleNamespace()

    monkeypatch.setattr(embeddings_module.genai, "Client", fake_client)
    client = get_embedding_client()
    assert isinstance(client, GeminiEmbeddingClient)
    assert client.model_name == "text-embedding-005"
    assert made["vertexai"] is True and made["project"] == "duck-project"


def test_factory_rejects_an_unknown_provider(monkeypatch, fresh_factory):
    monkeypatch.setenv("MODEL_PROVIDER", "openai")
    with pytest.raises(ValueError, match="Unknown MODEL_PROVIDER: 'openai'"):
        get_embedding_client()


def test_mock_embedder_records_calls_and_can_fail():
    mock = MockEmbeddingClient()
    vectors = mock.embed(["cache", "write-through"], "document")
    assert len(vectors) == 2 and len(vectors[0]) == len(vectors[1])
    assert mock.calls == [["cache", "write-through"]]
    mock.fail_with = RuntimeError("down")
    with pytest.raises(RuntimeError):
        mock.embed(["x"], "query")
