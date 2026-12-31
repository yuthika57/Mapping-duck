"""More retrieval cases: the math helpers, the keyword fallback, empty
courses, odd queries and vectors that cannot be compared."""

import math
from types import SimpleNamespace

import pytest

from app.ai.client import ModelUnavailableError
from app.models import Passage
from app.search import embed_missing, search_passages
from app.search.service import MAX_K, _keyword_rank, _words, cosine
from tests.fixtures import make_pdf
from tests.test_uploads import new_course, sign_up, upload

PAGES = [
    "Write-back caches mark a dirty bit and update memory only on eviction.",
    "Photosynthesis turns light energy into chemical energy in chloroplasts.",
    "TCP uses a three-way handshake with SYN, SYN-ACK and ACK segments.",
]


@pytest.fixture
def uploads(tmp_path, monkeypatch):
    monkeypatch.setenv("UPLOAD_DIR", str(tmp_path))
    return tmp_path


def course_with_notes(client, email="ana@example.edu", pages=PAGES):
    sign_up(client, email)
    cid = new_course(client)
    r = upload(client, cid, "notes.pdf", make_pdf(pages))
    assert r.status_code == 201, r.text
    return cid


def owner_id(db_factory, cid):
    with db_factory() as db:
        return db.query(Passage).filter(Passage.course_id == cid).first().user_id


def fake(text, doc=1, ordinal=0):
    """A stand-in passage for the pure ranking helpers."""
    return SimpleNamespace(text=text, document_id=doc, ordinal=ordinal)


# --- cosine ---------------------------------------------------------------------


def test_cosine_of_a_vector_with_itself_is_one():
    assert math.isclose(cosine([1.0, 2.0, 3.0], [1.0, 2.0, 3.0]), 1.0)


def test_cosine_of_opposite_and_orthogonal_vectors():
    assert math.isclose(cosine([1.0, 0.0], [-1.0, 0.0]), -1.0)
    assert cosine([1.0, 0.0], [0.0, 1.0]) == 0.0


def test_cosine_ignores_length():
    assert math.isclose(cosine([1.0, 1.0], [5.0, 5.0]), 1.0)


def test_cosine_with_a_zero_vector_is_zero_not_an_error():
    assert cosine([0.0, 0.0], [1.0, 2.0]) == 0.0
    assert cosine([0.0, 0.0], [0.0, 0.0]) == 0.0


def test_cosine_refuses_vectors_of_different_lengths():
    with pytest.raises(ValueError):
        cosine([1.0, 2.0], [1.0, 2.0, 3.0])


# --- keyword fallback -------------------------------------------------------------


def test_words_drop_short_and_common_words_and_ignore_case():
    assert _words("The CACHE and the TLB are on it") == {"cache", "tlb"}
    assert _words("what is this about") == set()
    assert _words("") == set()


def test_words_split_on_punctuation():
    # "way" is a stop word, so it is dropped too.
    assert _words("write-back, three-way; SYN/ACK") == {"write", "back", "three", "syn", "ack"}


def test_keyword_rank_scores_by_share_of_query_words():
    passages = [fake("cache memory", ordinal=0), fake("cache only", ordinal=1)]
    hits = _keyword_rank(passages, "cache memory", k=5)
    assert [h.passage.ordinal for h in hits] == [0, 1]
    assert hits[0].score == 1.0 and hits[1].score == 0.5


def test_keyword_rank_leaves_out_passages_with_no_shared_word():
    hits = _keyword_rank([fake("photosynthesis"), fake("cache")], "cache", k=5)
    assert len(hits) == 1 and hits[0].passage.text == "cache"


def test_keyword_rank_breaks_ties_by_document_then_position():
    passages = [fake("cache", doc=2, ordinal=0), fake("cache", doc=1, ordinal=3),
                fake("cache", doc=1, ordinal=1)]
    hits = _keyword_rank(passages, "cache", k=5)
    assert [(h.passage.document_id, h.passage.ordinal) for h in hits] == [(1, 1), (1, 3), (2, 0)]


def test_keyword_rank_with_only_stop_words_finds_nothing():
    assert _keyword_rank([fake("the and for")], "the and for", k=5) == []


def test_keyword_rank_respects_k():
    passages = [fake("cache", ordinal=i) for i in range(10)]
    assert len(_keyword_rank(passages, "cache", k=3)) == 3


# --- search_passages ------------------------------------------------------------


def test_course_with_no_passages_returns_nothing(client, uploads, embedder, db_factory):
    sign_up(client, "ana@example.edu")
    cid = new_course(client)
    with db_factory() as db:
        result = search_passages(db, embedder, 1, cid, "cache")
    assert result.mode == "semantic" and result.hits == []
    assert embedder.calls == []  # no model call for an empty course


def test_blank_query_returns_nothing_without_calling_the_model(
        client, uploads, embedder, db_factory):
    cid = course_with_notes(client)
    calls_before = len(embedder.calls)
    with db_factory() as db:
        result = search_passages(db, embedder, owner_id(db_factory, cid), cid, "   ")
    assert result.hits == []
    assert len(embedder.calls) == calls_before


@pytest.mark.parametrize("k, expected", [(0, 1), (-5, 1), (2, 2), (MAX_K + 50, 3)])
def test_k_is_clamped_in_the_service(client, uploads, embedder, db_factory, k, expected):
    cid = course_with_notes(client)
    with db_factory() as db:
        result = search_passages(db, embedder, owner_id(db_factory, cid), cid, "energy", k)
    assert len(result.hits) == expected


def test_search_of_someone_elses_course_id_finds_nothing(client, uploads, embedder, db_factory):
    cid = course_with_notes(client, "ana@example.edu")
    course_with_notes(client, "ben@example.edu")
    with db_factory() as db:
        ben = db.query(Passage).filter(Passage.course_id != cid).first().user_id
        assert search_passages(db, embedder, ben, cid, "photosynthesis").hits == []


def test_vectors_of_the_wrong_length_are_skipped(client, uploads, embedder, db_factory):
    cid = course_with_notes(client)
    with db_factory() as db:
        first = db.query(Passage).order_by(Passage.ordinal).first()
        first.embedding = [1.0, 0.0, 0.0]  # from some other model
        db.commit()
        result = search_passages(db, embedder, first.user_id, cid, "dirty bit caches", k=20)
        ids = [h.passage.id for h in result.hits]
    assert result.mode == "semantic"
    assert first.id not in ids and len(ids) == 2


def test_scores_come_back_sorted_and_rounded(client, uploads):
    cid = course_with_notes(client)
    r = client.get(f"/api/courses/{cid}/search", params={"q": "handshake segments", "k": 3})
    scores = [h["score"] for h in r.json()["results"]]
    assert scores == sorted(scores, reverse=True)
    assert all(round(s, 4) == s for s in scores)


def test_keyword_mode_through_the_api_with_no_shared_words(client, uploads, embedder):
    cid = course_with_notes(client)
    embedder.fail_with = ModelUnavailableError("down")
    r = client.get(f"/api/courses/{cid}/search", params={"q": "zebra giraffe"})
    assert r.status_code == 200
    assert r.json() == {"mode": "keyword", "results": []}


def test_unknown_course_is_404(client, uploads):
    sign_up(client, "ana@example.edu")
    r = client.get("/api/courses/12345/search", params={"q": "cache"})
    assert r.status_code == 404


def test_query_of_exactly_500_characters_is_allowed(client, uploads):
    cid = course_with_notes(client)
    ok = client.get(f"/api/courses/{cid}/search", params={"q": "c" * 500})
    too_long = client.get(f"/api/courses/{cid}/search", params={"q": "c" * 501})
    assert ok.status_code == 200 and too_long.status_code == 422


# --- embed_missing --------------------------------------------------------------


def test_embed_missing_only_embeds_what_has_no_vector(client, uploads, embedder, db_factory):
    cid = course_with_notes(client)
    uid = owner_id(db_factory, cid)
    with db_factory() as db:
        assert embed_missing(db, embedder, uid, course_id=cid) == 0
        one = db.query(Passage).first()
        one.embedding = None
        db.commit()
        text = one.text
        assert embed_missing(db, embedder, uid, course_id=cid) == 1
    assert embedder.calls[-1] == [text]


def test_embed_missing_saves_nothing_when_the_model_fails(client, uploads, embedder, db_factory):
    embedder.fail_with = ModelUnavailableError("down")
    cid = course_with_notes(client)
    uid = owner_id(db_factory, cid)
    with db_factory() as db, pytest.raises(ModelUnavailableError):
        embed_missing(db, embedder, uid, course_id=cid)
    with db_factory() as db:
        assert all(not p.embedding for p in db.query(Passage))


def test_embed_missing_never_touches_another_users_passages(
        client, uploads, embedder, db_factory):
    embedder.fail_with = ModelUnavailableError("down")
    ana = course_with_notes(client, "ana@example.edu")
    course_with_notes(client, "ben@example.edu")
    embedder.fail_with = None
    with db_factory() as db:
        assert embed_missing(db, embedder, owner_id(db_factory, ana)) == 3
        ben_rows = db.query(Passage).filter(Passage.course_id != ana).all()
        assert all(not p.embedding for p in ben_rows)
