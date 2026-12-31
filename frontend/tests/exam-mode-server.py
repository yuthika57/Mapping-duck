"""Disposable real API/SQLite exam browser harness with a synthetic model.

EXAM_SMOKE_DIR contains generated local artifacts only. This never contacts a
model provider. Use the real upload, map, exam, Fix and ownership routes.
"""

import json
import os
import re
import sys
import tempfile
from pathlib import Path

root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / "backend"))
artifacts = Path(os.environ.get("EXAM_SMOKE_DIR", tempfile.mkdtemp(prefix="exam-smoke-")))
artifacts.mkdir(parents=True, exist_ok=True)
os.environ.update(
    DATABASE_URL=f"sqlite:///{artifacts / 'smoke.sqlite'}",
    MODEL_PROVIDER="mock", COOKIE_SECURE="false", UPLOAD_DIR=str(artifacts / "uploads"),
)

from app.ai.client import ModelUnavailableError
from app.db import Base, get_engine
from app.main import app
from app.maps.router import model_client
from sqlalchemy import event


@event.listens_for(get_engine(), "connect")
def foreign_keys(connection, _):
    connection.execute("PRAGMA foreign_keys=ON")


Base.metadata.create_all(get_engine())


def block(prompt, name):
    return json.loads(re.search(rf"<{name}>\n(.*?)\n</{name}>", prompt, re.DOTALL)[1])


class SyntheticModel:
    def generate_json(self, *, schema, contents, **_):
        if (artifacts / "model-off").exists():
            raise ModelUnavailableError("Synthetic provider outage")
        prompt = "\n".join(contents)
        if schema.__name__ == "ExamDraft":
            targets = block(prompt, "exam_targets")
            # Candidate ordering can change as persistent edge IDs gain digits.
            # This synthetic script asks fixed questions, so choose their exact
            # targets instead of assuming the first candidates match the prose.
            concepts = [next(t for t in targets if t.get("node_id") == node_id)
                        for node_id in ("n1", "n2")]
            edge = next(t for t in targets if t["kind"] == "relationship"
                        and t["source"] == "n1" and t["target"] == "n2")

            def criterion(target, expected):
                return {"target_id": target["id"], "expected": expected,
                        "citation": target["citations"][0]}

            return schema.model_validate({"questions": [
                {"prompt": "Explain caching and give an example of a repeated request.",
                 "criteria": [criterion(concepts[0], "Caching stores frequently used data.")]},
                {"prompt": "How does caching use an eviction policy when space is full?",
                 "criteria": [criterion(edge, "The policy selects an entry for the cache to remove.")]},
                {"prompt": "A cache is full. Explain an eviction policy and how the cache uses it.",
                 "criteria": [criterion(concepts[1], "An eviction policy chooses what to remove."),
                              criterion(edge, "Caching uses the policy when space is full.")]},
            ]})
        if schema.__name__ == "ExamGrade":
            questions = block(prompt, "exam_questions")
            answers = {a["question_id"]: a["text"] for a in block(prompt, "exam_answers")}
            judgments = []
            for question in questions:
                answer = answers[question["id"]]
                wrong = "WRONG" in answer
                for criterion in question["criteria"]:
                    judgments.append({
                        "question_id": question["id"], "criterion_id": criterion["id"],
                        "student_quote": answer, "citation": criterion["citation"],
                        "status": "needs_practice" if wrong else "understood",
                        "reason": "contradiction" if wrong else "demonstrated",
                        "feedback": "Explain how the cache uses the policy to remove an entry."
                        if wrong else "Your answer demonstrates this requested idea.",
                        "confidence": 0.95,
                    })
            return schema.model_validate({"judgments": judgments})
        pid, text = re.findall(r'<passage id="([^"]+)">\n(.*?)\n</passage>', prompt, re.DOTALL)[0]
        quote = text.split(".")[0] + "."
        citation = {"passage_id": pid, "quote": quote}
        if schema.__name__ == "ConceptMap":
            labels = ["Caching", "Eviction policy", "Write-back", "Write-through"]
            return schema.model_validate({
                "nodes": [{"id": f"n{i+1}", "label": label, "summary": quote,
                           "confidence": 0.95, "citations": [citation]}
                          for i, label in enumerate(labels)],
                "edges": [
                    {"source": "n1", "target": "n2", "relation": "uses", "confidence": 0.95,
                     "citations": [citation]},
                    {"source": "n3", "target": "n4", "relation": "differs from", "confidence": 0.95,
                     "citations": [citation]},
                ],
            })
        if schema.__name__ == "Quiz":
            focus = re.search(r"focus concept is the node with id '([^']+)'", prompt)[1]
            return schema.model_validate({"questions": [
                {"node_id": focus, "question": f"Practice question {i+1}: what is caching for?",
                 "choices": ["Serve repeated requests", "Discard every request"], "answer_index": 0,
                 "explanation": "Caching stores frequently used data.", "citation": citation}
                for i in range(3)
            ]})
        raise AssertionError(f"Unexpected synthetic model call: {schema.__name__}")


app.dependency_overrides[model_client] = SyntheticModel
print(f"Exam smoke artifacts: {artifacts}", flush=True)
if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=int(os.environ.get("EXAM_SMOKE_PORT", "18039")))
