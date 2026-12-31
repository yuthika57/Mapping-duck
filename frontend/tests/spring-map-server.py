"""Local Spring smoke: real API, validators, authentication and SQLite storage.

Run from the repository root with backend dependencies installed:
SPRING_MAP_SMOKE_DIR=/private/tmp/spring-map-smoke python frontend/tests/spring-map-server.py
The directory must be disposable; DATABASE_URL is always replaced with local
SQLite. Only model generation is synthetic; embeddings use MODEL_PROVIDER=mock.
"""

import importlib.metadata
import json
import os
import platform
import re
import sqlite3
import sys
import tempfile
from pathlib import Path

root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / "backend"))
directory = os.environ.get("SPRING_MAP_SMOKE_DIR")
artifacts = Path(directory if directory else tempfile.mkdtemp(prefix="spring-map-api-"))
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
        with (artifacts / "model-calls.jsonl").open("a") as log:
            log.write(json.dumps({"schema": schema.__name__}) + "\n")
        if (artifacts / "model-off").exists():
            raise ModelUnavailableError("Synthetic model unavailable")
        if schema.__name__ == "FollowUp":
            return schema.model_validate({"needed": False})
        if schema.__name__ == "Hint":
            return schema.model_validate(
                {"nudge": "Think about when memory gets the new value."}
            )

        prompt = contents if isinstance(contents, str) else "\n".join(contents)
        passages = re.findall(
            r'<passage id="([^"]+)">\n(.*?)\n</passage>', prompt, re.DOTALL
        )
        if not passages:
            raise AssertionError(
                "Synthetic map/compare requires real uploaded passages"
            )
        pid, source = passages[0]
        sentences = [
            sentence.strip() + "." for sentence in source.split(".") if sentence.strip()
        ]

        def cite(index=0):
            return {
                "passage_id": pid,
                "quote": sentences[min(index, len(sentences) - 1)],
            }

        if schema.__name__ == "ConceptMap":
            labels = [
                "Cache",
                "Write-through",
                "Eviction policy",
                "Benchmark",
                "Memory hierarchy",
                "A disconnected concept",
            ]
            nodes = [
                {
                    "id": f"n{index + 1}",
                    "label": label,
                    "summary": sentences[index % len(sentences)],
                    "confidence": 0.5 if index == 4 else 0.95,
                    "citations": [cite(index)],
                }
                for index, label in enumerate(labels)
            ]
            relationships = [
                ("n1", "n2", "uses"),
                ("n1", "n2", "relates to"),
                ("n1", "n3", "uses"),
                ("n2", "n4", "is measured by"),
                ("n3", "n4", "is measured by"),
                ("n4", "n1", "evaluates"),
                ("n1", "n5", "fits within"),
            ]
            edges = [
                {
                    "source": a,
                    "target": b,
                    "relation": relation,
                    "confidence": 0.9,
                    "citations": [cite()],
                }
                for a, b, relation in relationships
            ]
            return schema.model_validate({"nodes": nodes, "edges": edges})
        if schema.__name__ != "CompareResult":
            raise AssertionError(f"Unexpected schema: {schema.__name__}")
        keys = set(re.findall(r'<node id="([^"]+)">', prompt))
        flags = [
            {
                "node_id": "n1",
                "status": "correct",
                "reason": "Your explanation matches the cache notes.",
                "student_quote": "A cache stores recently used data close to the processor",
                "citation": cite(),
            },
            {
                "node_id": "n2",
                "status": "incorrect",
                "reason": "Your notes say every store goes to memory immediately.",
                "student_quote": "Write-through only writes to the cache and updates memory later",
                "citation": cite(1),
            },
            {
                "node_id": "n3",
                "status": "missing",
                "reason": "Your explanation leaves out the eviction policy.",
                "student_quote": None,
                "citation": cite(2),
            },
            {
                "node_id": "n4",
                "status": "not_covered",
                "reason": "The notes do not specify benchmark duration.",
                "student_quote": "Benchmark requires five seconds",
                "citation": None,
            },
        ]
        return schema.model_validate(
            {
                "flags": [
                    {**flag, "confidence": 0.95}
                    for flag in flags
                    if flag["node_id"] in keys
                ]
            }
        )


app.dependency_overrides[model_client] = lambda: SyntheticModel()
(artifacts / "environment.json").write_text(
    json.dumps(
        {
            "python": platform.python_version(),
            "sqlite": sqlite3.sqlite_version,
            "packages": {
                name: importlib.metadata.version(name)
                for name in ("fastapi", "pydantic", "sqlalchemy", "uvicorn")
            },
            "database": "file-backed SQLite, foreign_keys=ON",
            "model": "deterministic synthetic generation; mock embeddings; no model credentials",
        },
        indent=2,
    )
    + "\n"
)

if __name__ == "__main__":
    import uvicorn

    print(f"Spring smoke artifacts: {artifacts}", flush=True)
    uvicorn.run(
        app, host="127.0.0.1", port=int(os.environ.get("SPRING_MAP_API_PORT", "18092"))
    )
