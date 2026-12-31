"""Local synthetic Fix smoke server: real routes, validators and SQLite storage.

Run with the backend dependencies installed. No network model or real material.
FIX_UI_SMOKE_DIR selects a disposable artifact directory; deleting its model-off
file restores the deterministic model. Never point this at a production database.
"""

import os
import re
import sys
import tempfile
from pathlib import Path

root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / "backend"))
artifacts = Path(
    os.environ.get("FIX_UI_SMOKE_DIR", tempfile.mkdtemp(prefix="fix-ui-api-"))
)
artifacts.mkdir(parents=True, exist_ok=True)
os.environ.update(
    DATABASE_URL=f"sqlite:///{artifacts / 'smoke.sqlite'}",
    MODEL_PROVIDER="mock",
    COOKIE_SECURE="false",
    UPLOAD_DIR=str(artifacts / "uploads"),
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


class SyntheticModel:
    def generate_json(self, *, schema, contents, **_):
        if (artifacts / "model-off").exists():
            raise ModelUnavailableError("Synthetic model unavailable")
        prompt = "\n".join(contents)
        if schema.__name__ == "FollowUp":
            return schema.model_validate({"needed": False})
        if schema.__name__ == "Hint":
            return schema.model_validate(
                {"nudge": "Think about how the cache decides what to keep."}
            )
        pid, source = re.findall(
            r'<passage id="([^"]+)">\n(.*?)\n</passage>', prompt, re.DOTALL
        )[0]
        quote = source.split(".")[0] + "."
        citation = {"passage_id": pid, "quote": quote}
        if schema.__name__ == "ConceptMap":
            labels = ["Caching", "Frequently used data"] + [
                f"Cache concept {i}" for i in range(3, 13)
            ]
            nodes = [
                {
                    "id": f"n{i + 1}",
                    "label": label,
                    "summary": quote,
                    "citations": [citation],
                    "confidence": 0.95,
                }
                for i, label in enumerate(labels)
            ]
            edges = [
                {
                    "source": "n1",
                    "target": f"n{i}",
                    "relation": "relates to",
                    "confidence": 0.9,
                    "citations": [citation],
                }
                for i in range(2, 13)
            ]
            return schema.model_validate({"nodes": nodes, "edges": edges})
        keys = re.findall(r'<node id="([^"]+)">', prompt)
        if schema.__name__ == "Quiz":
            focus = re.search(
                r"focus concept is the node with id '([^']+)'", prompt
            ).group(1)
            neighbor = next((key for key in keys if key != focus), focus)
            return schema.model_validate(
                {
                    "questions": [
                        {
                            "node_id": node,
                            "question": f"Synthetic check {i + 1}: why keep frequently used data?",
                            "choices": [
                                "To serve repeated requests quickly",
                                "To discard every request",
                                "To remove all storage",
                            ],
                            "answer_index": 0,
                            "explanation": "A cache keeps frequently used data for subsequent requests.",
                            "citation": citation,
                        }
                        for i, node in enumerate([focus, focus, neighbor])
                    ]
                }
            )
        return schema.model_validate(
            {
                "flags": [
                    {
                        "node_id": key,
                        "status": "incorrect" if key == "n1" else "missing",
                        "student_quote": "I remember the title of these notes"
                        if key == "n1"
                        else None,
                        "reason": "Your explanation leaves out this idea from the synthetic notes.",
                        "citation": citation,
                        "confidence": 0.95,
                    }
                    for key in keys
                ]
            }
        )


app.dependency_overrides[model_client] = lambda: SyntheticModel()
print(f"Fix smoke artifacts: {artifacts}", flush=True)
if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        app, host="127.0.0.1", port=int(os.environ.get("FIX_UI_API_PORT", "18087"))
    )
