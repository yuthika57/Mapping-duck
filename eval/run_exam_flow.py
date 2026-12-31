"""Real-model Exam-to-Fix API smoke using synthetic notes and a disposable database.

Run from the repository root with Google Application Default Credentials:
    MODEL_PROVIDER=gemini python eval/run_exam_flow.py --out /tmp/exam-flow.json

This uses the real FastAPI routes through TestClient and local SQLite, not a
deployed server or browser. No model responses or saved questions are seeded.
Map, exam generation, grading, Fix quiz generation and upload embeddings use
the configured real providers. The report contains synthetic content only.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import sys
import tempfile
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))
log = logging.getLogger(__name__)

SOURCE = """A thermostat measures the room temperature and compares it with a target temperature.
A heater supplies heat energy to a room.
When room temperature exceeds the target, the thermostat reduces the heater's output.
A logger records the temperature once per hour.
An archive stores records for later inspection.
The logger sends its records to the archive.
"""
WRONG_ANSWER = (
    "The thermostat stores old records; it does not measure room temperature or compare "
    "it with a target. The heater removes heat from the room rather than supplying it. "
    "When the room is above the target the thermostat increases heater output. "
    "The logger never records temperatures and sends no records to the archive. "
    "The archive immediately destroys every record instead of storing it."
)


def run(client, report: dict) -> None:
    def request(method: str, path: str, expected: int = 200, **kwargs):
        response = client.request(method, f"/api{path}", **kwargs)
        report["requests"].append({"method": method, "path": path,
                                   "status": response.status_code})
        assert response.status_code == expected, f"{method} {path}: {response.status_code} {response.text}"
        return response.json()

    request("POST", "/auth/register", 201, json={
        "email": f"exam-flow-{uuid4().hex}@example.test", "password": "Synthetic-exam-flow-123!",
    })
    course = request("POST", "/courses", 201, json={"name": "Synthetic thermostat exam flow"})
    cid = course["id"]
    document = request("POST", f"/courses/{cid}/documents", 201,
                       files={"file": ("thermostat-notes.txt", SOURCE, "text/plain")},
                       data={"kind": "notes"})
    map_data = request("POST", f"/courses/{cid}/maps", 201,
                       json={"document_ids": [document["id"]]})
    report["map"] = map_data
    assert len(map_data["nodes"]) >= 2 and map_data["edges"], "Map lacks exam prerequisites"
    print("Real map generated", flush=True)
    exam = request("POST", f"/maps/{map_data['id']}/exams", 201,
                   json={"request_id": str(uuid4())})
    report["exam"] = exam
    assert len(exam["questions"]) == 3
    assert all(set(q) == {"id", "position", "prompt"} for q in exam["questions"])
    print("Real exam generated", flush=True)
    notebook_before = request("GET", f"/courses/{cid}/notebook")
    grade_id = str(uuid4())
    answers = [{"question_id": q["id"], "text": WRONG_ANSWER} for q in exam["questions"]]
    attempt = request("POST", f"/exams/{exam['id']}/attempts", 201,
                      json={"request_id": grade_id, "answers": answers})
    report["exam_attempt_before_fix"] = attempt
    assert attempt["state"] == "completed" and attempt["grading_complete"]
    assert attempt["answers"] == answers
    assert request("GET", f"/exam-requests/{grade_id}")["state"] == "completed"
    assert request("GET", f"/courses/{cid}/notebook") == notebook_before
    targets = attempt["results"]["targets"]
    assert all(t["status"] == "untested" for t in targets if not t["criterion_ids"])
    practice = [t for t in targets if t["kind"] == "concept" and t["status"] == "needs_practice"]
    assert practice, "No concept marked needs_practice for the deliberately wrong answers"
    focus = practice[0]
    report["fix_target"] = focus
    print(f"Real grading completed; Fix target: {focus['label']}", flush=True)
    # Exam findings are not Compare flags. Match the UI's exact-map concept path.
    quiz = request("POST", f"/maps/{map_data['id']}/nodes/{focus['node_id']}/quiz", 201,
                   json={})
    report["fix_quiz"] = quiz
    assert quiz["map_id"] == map_data["id"] and quiz["node_id"] == focus["node_id"]
    assert quiz["questions"] and all("answer_index" not in q for q in quiz["questions"])
    # Choose the first options, then use only the returned feedback to retry.
    first = request("POST", f"/quizzes/{quiz['id']}/attempts", 201,
                    json={"answers": [0] * len(quiz["questions"])})
    report["fix_first_attempt"] = first
    assert first["total"] == len(quiz["questions"])
    assert all(r["source"]["passage_id"] and r["source"]["quote"] for r in first["results"])
    retry = request("POST", f"/quizzes/{quiz['id']}/attempts", 201,
                    json={"answers": [r["answer_index"] for r in first["results"]]})
    report["fix_feedback_guided_retry"] = retry
    assert retry["passed"] and retry["score"] == retry["total"]
    after = request("GET", f"/exam-attempts/{attempt['id']}")
    report["exam_attempt_after_fix"] = after
    assert after == attempt, "Fix changed the saved exam attempt"
    assert request("GET", f"/exams/{exam['id']}") == exam
    history = request("GET", f"/exams/{exam['id']}/attempts")["items"]
    assert len(history) == 1 and history[0]["id"] == attempt["id"]
    report["checks"] = ["real map, exam, grading and Fix generation", "private rubric before submission",
                        "deliberate misconception marked needs_practice", "unasked targets remain untested",
                        "exam grading leaves Notebook unchanged", "exact-map Fix without a fabricated flag",
                        "Fix feedback and successful feedback-guided retry", "saved exam unchanged after Fix"]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", type=Path, default=ROOT / "eval/exam_flow_results.json")
    args = parser.parse_args()
    from app.ai import ModelSettings

    settings = ModelSettings.from_env()
    if settings.provider != "gemini":
        parser.error("This runner requires MODEL_PROVIDER=gemini; mock results are not accepted.")
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    report = {
        "verification_kind": "live_model_local_api", "transport": "FastAPI TestClient / disposable SQLite",
        "model": settings.model, "run_at": datetime.now(UTC).isoformat(timespec="seconds"),
        "source": SOURCE, "requests": [], "passed": False,
        "limitations": ["No browser or deployed-server verification; SQLite does not test MySQL locking.",
                        "One synthetic topic/run does not establish general grading accuracy.",
                        "Fix retry uses disclosed answer keys; it does not demonstrate learning."],
    }
    try:
        with tempfile.TemporaryDirectory(prefix="mappingduck-exam-flow-") as tmp:
            os.environ.update(DATABASE_URL=f"sqlite:///{tmp}/flow.sqlite", COOKIE_SECURE="false",
                              UPLOAD_DIR=f"{tmp}/uploads")
            from fastapi.testclient import TestClient
            from sqlalchemy import event

            from app.db import Base, get_engine
            from app.main import app

            engine = get_engine()

            @event.listens_for(engine, "connect")
            def foreign_keys(connection, _):
                connection.execute("PRAGMA foreign_keys=ON")

            Base.metadata.create_all(engine)
            try:
                with TestClient(app) as client:
                    run(client, report)
                report["passed"] = True
            finally:
                engine.dispose()
    except Exception as exc:
        report["error_type"] = type(exc).__name__
        if isinstance(exc, AssertionError):
            report["error"] = str(exc)
        log.exception("Real-model Exam-to-Fix flow failed")
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"passed": report["passed"], "model": settings.model, "report": str(args.out)}))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
