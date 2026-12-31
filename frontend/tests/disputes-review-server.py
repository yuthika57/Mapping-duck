"""Disposable dispute/review smoke server, real routes and SQLite storage.

Extends the existing Fix synthetic model. No network model or real student data.
Run against a fresh DISPUTES_SMOKE_DIR; the app always uses that directory's DB.
"""

import json
import os
import platform
import runpy
import sqlite3
import tempfile
from datetime import datetime
from pathlib import Path

artifacts = Path(os.environ.get(
    "DISPUTES_SMOKE_DIR", tempfile.mkdtemp(prefix="disputes-review-api-")
))
os.environ["FIX_UI_SMOKE_DIR"] = str(artifacts)
fixture = runpy.run_path(str(Path(__file__).with_name("fix-ui-server.py")))
app = fixture["app"]

from app.auth.security import hash_password
from app.ai import FlagStatus
from app.db import get_engine
from app.maps.router import model_client
from app.models import Course, CourseMap, Explanation, ExplanationFlag, MapNode, MapShare, User
from sqlalchemy.orm import Session

PRIVATE = "PRIVATE_REVIEW_SENTINEL"
PASSWORD = "Synthetic-browser-password-123"


class ReviewModel(fixture["SyntheticModel"]):
    def generate_json(self, *, schema, contents, **kwargs):
        with (artifacts / "model-calls.jsonl").open("a") as calls:
            calls.write(json.dumps({"schema": schema.__name__}) + "\n")
        value = super().generate_json(schema=schema, contents=contents, **kwargs)
        if schema.__name__ == "ConceptMap":
            value.nodes = value.nodes[:4]
            value.nodes[-1].confidence = 0.3
            value.nodes[-1].label = (
                "Cache concept with a deliberately long name covering memory hierarchy, "
                "eviction policies, repeated requests and storage"
            )
            value.edges = [edge for edge in value.edges if edge.target in {"n2", "n3", "n4"}]
        if hasattr(value, "flags"):
            for flag in value.flags:
                if flag.node_id == "n2":
                    flag.status = FlagStatus.CORRECT
                elif flag.node_id == "n4":
                    flag.status = FlagStatus.NOT_COVERED
                    flag.citation = None
                flag.reason = f"{PRIVATE}: original comparison feedback for {flag.node_id}."
        return value


app.dependency_overrides[model_client] = lambda: ReviewModel()

if not (artifacts / "fixture.json").exists():
    with Session(get_engine()) as db:
        admin = User(email="dispute-admin@example.test", role="admin",
                     password_hash=hash_password(PASSWORD))
        viewer = User(email="dispute-viewer@example.test", role="viewer",
                      password_hash=hash_password(PASSWORD))
        owner = User(email="private-review-owner@example.test", role="student",
                     password_hash=hash_password(PASSWORD))
        db.add_all([admin, viewer, owner])
        db.flush()
        course = Course(user_id=owner.id, name=f"{PRIVATE} course")
        db.add(course)
        db.flush()
        course_map = CourseMap(user_id=owner.id, course_id=course.id,
                               passages_hash="synthetic", passage_count=0)
        db.add(course_map)
        db.flush()
        node = MapNode(map_id=course_map.id, key="fixture",
                       label=f"{PRIVATE} concept", summary=f"{PRIVATE} summary",
                       confidence=0.2, check_this=True)
        db.add(node)
        db.flush()
        db.add(MapShare(map_id=course_map.id, owner_id=owner.id,
                        viewer_email=viewer.email))
        stamp = datetime(2026, 12, 1, 12, 0, 0)
        flags = []
        for i in range(55):
            explanation = Explanation(user_id=owner.id, course_id=course.id,
                                      map_id=course_map.id, topic=["fixture"],
                                      text=f"{PRIVATE} explanation {i}",
                                      follow_up_question=f"{PRIVATE} question",
                                      follow_up_answer=f"{PRIVATE} answer",
                                      unjudged=[], changed_count=0)
            db.add(explanation)
            db.flush()
            flag = ExplanationFlag(explanation_id=explanation.id, node_id=node.id,
                                   status=("incorrect", "correct", "missing", "not_covered")[i % 4],
                                   reason=f"{PRIVATE} reason", quote=f"{PRIVATE} quote",
                                   student_quote=f"{PRIVATE} student quote",
                                   hint=f"{PRIVATE} hint", confidence=0.9,
                                   disputed_at=stamp)
            db.add(flag)
            flags.append(flag)
        db.commit()
        (artifacts / "fixture.json").write_text(json.dumps({
            "admin": admin.email, "viewer": viewer.email, "owner": owner.email,
            "password": PASSWORD, "privateMarker": PRIVATE,
            "mapId": course_map.id, "courseId": course.id,
            "flagIds": [flag.id for flag in flags],
        }, indent=2))

(artifacts / "environment.json").write_text(json.dumps({
    "python": platform.python_version(), "sqlite": sqlite3.sqlite_version,
    "database": "temporary SQLite with foreign keys enabled",
    "model": "deterministic synthetic model; no network model",
}, indent=2))

if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="127.0.0.1",
                port=int(os.environ.get("DISPUTES_API_PORT", "18094")))
