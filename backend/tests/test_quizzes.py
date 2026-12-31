"""Fix quizzes through the API: write, retake, grade, owner checks, failures."""

import pytest

from app.ai import MockModelClient, ModelOutputError, ModelUnavailableError
from app.main import app
from app.maps.router import model_client
from app.quizzes import router as quizzes_router
from tests.test_maps import (
    CACHE_TEXT,
    WRITE_TEXT,
    cite,
    course_with_notes,
    sign_up,
    two_node_map,
)

OTHER_TEXT = "Virtual memory gives each process its own address space."


@pytest.fixture
def uploads(tmp_path, monkeypatch):
    monkeypatch.setenv("UPLOAD_DIR", str(tmp_path))
    return tmp_path


@pytest.fixture
def model(client):
    """The mock model that map and quiz endpoints use. Queue replies on .responses."""
    mock = MockModelClient()
    app.dependency_overrides[model_client] = lambda: mock
    return mock


def built_map(client, model):
    """A signed-in student with a two-node map plus an unrelated passage.
    Returns (map_id, passage ids)."""
    sign_up(client, "ana@example.edu")
    cid, (p1, p2, p3) = course_with_notes(client, CACHE_TEXT, WRITE_TEXT, OTHER_TEXT)
    model.responses.append(two_node_map(p1, p2))
    r = client.post(f"/api/courses/{cid}/maps")
    assert r.status_code == 201, r.text
    return r.json()["id"], (p1, p2, p3)


def question(node, pid, quote, answer=1, text="Q?"):
    return {
        "node_id": node, "question": text, "choices": ["A", "B", "C"],
        "answer_index": answer, "explanation": "Because the slides say so.",
        "citation": cite(pid, quote),
    }


def quiz_reply(p1, p2):
    return {"questions": [
        question("n2", p2, "write every store to memory immediately", 1, "What does it do?"),
        question("n1", p1, "stores recently used data close to the processor", 2, "Where?"),
    ]}


def test_write_quiz_without_answers_then_grade(client, uploads, model):
    map_id, (p1, p2, p3) = built_map(client, model)
    model.responses.append(quiz_reply(p1, p2))

    r = client.post(f"/api/maps/{map_id}/nodes/n2/quiz")
    assert r.status_code == 201, r.text
    quiz = r.json()
    assert quiz["node_id"] == "n2" and quiz["removed_count"] == 0
    assert quiz["questions"] == [
        {"position": 0, "node_id": "n2", "question": "What does it do?",
         "choices": ["A", "B", "C"]},
        {"position": 1, "node_id": "n1", "question": "Where?", "choices": ["A", "B", "C"]},
    ]
    assert "answer" not in r.text and "explanation" not in r.text  # no answer key yet

    # The model saw the branch (n2 and its neighbour n1) and only their passages.
    _, nodes, passages = model.calls[-1].contents
    assert "Write-through" in nodes and "Cache" in nodes
    assert p1 in passages and p2 in passages and p3 not in passages

    assert client.get(f"/api/quizzes/{quiz['id']}").json() == quiz

    r = client.post(f"/api/quizzes/{quiz['id']}/attempts", json={"answers": [1, 0]})
    assert r.status_code == 201, r.text
    graded = r.json()
    assert (graded["score"], graded["total"], graded["passed"]) == (1, 2, False)
    first, second = graded["results"]
    assert first["correct"] is True and second["correct"] is False
    assert second["answer_index"] == 2
    assert first["source"] == {
        "passage_id": p2, "location": "notes1.txt",
        "quote": "write every store to memory immediately",
    }

    r = client.post(f"/api/quizzes/{quiz['id']}/attempts", json={"answers": [1, 2]})
    assert r.json()["passed"] is True


def test_bad_questions_are_removed_before_saving(client, uploads, model):
    map_id, (p1, p2, p3) = built_map(client, model)
    reply = quiz_reply(p1, p2)
    reply["questions"].append(question("n1", p3, "its own address space", text="Leak?"))
    model.responses.append(reply)

    quiz = client.post(f"/api/maps/{map_id}/nodes/n1/quiz").json()
    # p3 is this student's, but no node in the branch cites it, so it is out of scope.
    assert [q["question"] for q in quiz["questions"]] == ["What does it do?", "Where?"]
    assert quiz["removed_count"] == 1


@pytest.mark.parametrize("answers", [[1], [1, 2, 0], [1, 3], [-1, 0]])
def test_attempt_must_answer_each_question_with_a_real_choice(client, uploads, model, answers):
    map_id, (p1, p2, _) = built_map(client, model)
    model.responses.append(quiz_reply(p1, p2))
    quiz_id = client.post(f"/api/maps/{map_id}/nodes/n1/quiz").json()["id"]
    assert client.post(f"/api/quizzes/{quiz_id}/attempts",
                       json={"answers": answers}).status_code == 422


def test_other_students_cannot_write_read_or_answer(client, uploads, model):
    map_id, (p1, p2, _) = built_map(client, model)
    model.responses.append(quiz_reply(p1, p2))
    quiz_id = client.post(f"/api/maps/{map_id}/nodes/n1/quiz").json()["id"]

    sign_up(client, "eve@example.edu")
    calls = len(model.calls)
    assert client.post(f"/api/maps/{map_id}/nodes/n1/quiz").status_code == 404
    assert client.get(f"/api/quizzes/{quiz_id}").status_code == 404
    assert client.post(f"/api/quizzes/{quiz_id}/attempts",
                       json={"answers": [0, 0]}).status_code == 404
    assert len(model.calls) == calls  # the model was never asked


def test_unknown_node_is_404(client, uploads, model):
    map_id, _ = built_map(client, model)
    assert client.post(f"/api/maps/{map_id}/nodes/n9/quiz").status_code == 404


@pytest.mark.parametrize("failure, code", [
    (ModelUnavailableError("slow"), 503),
    (ModelOutputError("bad json"), 502),
    ({"questions": []}, 502),  # nothing survived validation
])
def test_model_failures_give_a_message_and_save_nothing(client, uploads, model, failure, code):
    map_id, _ = built_map(client, model)
    model.responses.append(failure)
    r = client.post(f"/api/maps/{map_id}/nodes/n1/quiz")
    assert r.status_code == code
    assert r.json()["detail"]


def test_deleting_the_map_deletes_its_quizzes(client, uploads, model):
    map_id, (p1, p2, _) = built_map(client, model)
    model.responses.append(quiz_reply(p1, p2))
    quiz_id = client.post(f"/api/maps/{map_id}/nodes/n1/quiz").json()["id"]
    client.post(f"/api/quizzes/{quiz_id}/attempts", json={"answers": [0, 0]})

    assert client.delete(f"/api/maps/{map_id}").status_code == 204
    assert client.get(f"/api/quizzes/{quiz_id}").status_code == 404


def test_limit_on_quizzes_per_node(client, uploads, model, monkeypatch):
    monkeypatch.setattr(quizzes_router, "MAX_QUIZZES_PER_NODE", 1)
    map_id, (p1, p2, _) = built_map(client, model)
    model.responses.append(quiz_reply(p1, p2))
    assert client.post(f"/api/maps/{map_id}/nodes/n1/quiz").status_code == 201
    calls = len(model.calls)
    assert client.post(f"/api/maps/{map_id}/nodes/n1/quiz").status_code == 422
    assert len(model.calls) == calls


# --- Quizzes that target the mistake that opened Fix --------------------------

WRONG = "Write-through only writes to the cache and updates memory later"


def compared(client, model, map_id, p1, p2):
    """Save an explanation with a green n1 and a red n2; return {node: flag id}."""
    from app.explain.router import compare_limiter

    compare_limiter._failures.clear()
    model.responses.append({"flags": [
        {"node_id": "n1", "status": "correct", "reason": "Matches.", "confidence": 0.9,
         "citation": cite(p1, "stores recently used data close to the processor"),
         "student_quote": "A cache stores recently used data"},
        {"node_id": "n2", "status": "incorrect", "reason": "Memory is updated now.",
         "confidence": 0.9, "citation": cite(p2, "write every store to memory immediately"),
         "student_quote": WRONG},
    ]})
    r = client.post(f"/api/maps/{map_id}/explanations", json={
        "topic": ["n1", "n2"],
        "text": "A cache stores recently used data close to the processor. " + WRONG + ".",
    })
    assert r.status_code == 201, r.text
    return {f["node_id"]: f["id"] for f in r.json()["flags"]}


def test_quiz_from_a_red_finding_tests_that_mistake_first(client, uploads, model):
    map_id, (p1, p2, _) = built_map(client, model)
    flags = compared(client, model, map_id, p1, p2)
    # The model puts another concept first; the server moves the focus question up.
    model.responses.append({"questions": [
        question("n1", p1, "stores recently used data close to the processor", 2, "Where?"),
        question("n2", p2, "write every store to memory immediately", 1, "When is memory written?"),
    ]})
    r = client.post(f"/api/maps/{map_id}/nodes/n2/quiz", json={"flag_id": flags["n2"]})
    assert r.status_code == 201, r.text
    assert [q["node_id"] for q in r.json()["questions"]] == ["n2", "n1"]
    assert r.json()["questions"][0]["question"] == "When is memory written?"

    instructions, *blocks = model.calls[-1].contents
    assert "Question 1 must be about the focus concept" in instructions
    assert WRONG not in instructions  # the student's words stay in the data block
    assert f"<student_text>\n{WRONG}\n</student_text>" in blocks


def test_quiz_without_a_red_finding_is_general(client, uploads, model):
    map_id, (p1, p2, _) = built_map(client, model)
    flags = compared(client, model, map_id, p1, p2)
    for body in (None, {"flag_id": flags["n1"]}):  # no finding; a green finding
        model.responses.append({"questions": [
            question("n1", p1, "stores recently used data close to the processor", 2),
        ]})
        r = client.post(f"/api/maps/{map_id}/nodes/n1/quiz", json=body)
        assert r.status_code == 201, r.text
        assert not any("<student_text>" in c for c in model.calls[-1].contents)


def test_quiz_from_a_disputed_red_finding_is_general(client, uploads, model):
    map_id, (p1, p2, _) = built_map(client, model)
    flags = compared(client, model, map_id, p1, p2)
    assert client.post(f"/api/flags/{flags['n2']}/dispute").status_code == 200
    model.responses.append({"questions": [
        question("n2", p2, "write every store to memory immediately", 1),
    ]})
    r = client.post(f"/api/maps/{map_id}/nodes/n2/quiz", json={"flag_id": flags["n2"]})
    assert r.status_code == 201, r.text
    assert not any(WRONG in c for c in model.calls[-1].contents)


def test_finding_must_be_the_students_own_on_this_concept(client, uploads, model):
    map_id, (p1, p2, _) = built_map(client, model)
    flags = compared(client, model, map_id, p1, p2)
    calls = len(model.calls)
    # A finding on another concept, and one that does not exist.
    for flag_id in (flags["n2"], 999999):
        r = client.post(f"/api/maps/{map_id}/nodes/n1/quiz", json={"flag_id": flag_id})
        assert r.status_code == 404
    # Another student cannot use Ana's finding on their own map.
    sign_up(client, "ben@example.edu")
    cid, (q1, q2) = course_with_notes(client, CACHE_TEXT, WRITE_TEXT)
    model.responses.append(two_node_map(q1, q2))
    ben_map = client.post(f"/api/courses/{cid}/maps").json()["id"]
    r = client.post(f"/api/maps/{ben_map}/nodes/n2/quiz", json={"flag_id": flags["n2"]})
    assert r.status_code == 404
    assert len(model.calls) == calls + 1  # only Ben's map build reached the model
