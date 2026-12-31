"""POST /api/flags/{flag_id}/hint: a nudge for a red or gray concept.

The Compare screen shows a red ("incorrect") or gray ("missing") concept
without its answer first. The student can ask for a hint, then reveal the
cited passage. The hint comes from app/ai/hint.py, built only from this
flag's own passages, and is checked in code so it never gives the answer
away. Where to re-read comes from the database, not the model.

Owner-scoped like the rest (threat model T6): another user's flag is 404.
A model hint is cached on the flag, so asking again costs nothing. When the
model is unavailable or the user's model budget is used up, the safe
fallback hint is returned instead of an error: a hint must always work.
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from app.ai.hint import fallback_hint, make_hint
from app.auth.deps import CurrentUser, DbSession
from app.auth.ratelimit import COST_COMPARE, model_quota
from app.explain.ownership import own_flag
from app.maps.router import ModelClientDep
from app.models import ExplanationFlag, MapCitation

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["explain"])

HINT_STATUSES = ("incorrect", "missing")


class HintOut(BaseModel):
    flag_id: int
    nudge: str
    # Where to re-read, e.g. "week5-slides.pdf, slide 9"; None if the file is gone.
    location: str | None
    source: str  # "model", "cached" or "fallback"


def _flag_passages(flag: ExplanationFlag) -> tuple[dict[str, str], str | None]:
    """This flag's own passages: the one it cites, then its concept's
    citations. All belong to the owner (the flag's explanation, map and
    passages are all theirs). Also the location to re-read."""
    passages: dict[str, str] = {}
    location = None
    if flag.passage is not None:
        passages[flag.passage.public_id] = flag.passage.text
        location = flag.passage.location
    citations: list[MapCitation] = flag.node.citations
    for citation in citations:
        if citation.passage is not None:
            passages.setdefault(citation.passage.public_id, citation.passage.text)
            location = location or citation.passage.location
    return passages, location


@router.post("/flags/{flag_id}/hint", response_model=HintOut)
def get_hint(
    flag_id: int, user: CurrentUser, db: DbSession, client: ModelClientDep
) -> HintOut:
    flag = own_flag(db, user.id, flag_id)
    if flag.disputed_at is not None:
        raise HTTPException(422, "This finding is disputed. You can inspect its original feedback.")
    if flag.status not in HINT_STATUSES:
        raise HTTPException(422, "Hints are for concepts marked wrong or skipped.")
    passages, location = _flag_passages(flag)
    label = flag.node.label

    if flag.hint:
        return HintOut(flag_id=flag.id, nudge=flag.hint, location=location, source="cached")

    # A hint is cheap but still a model call: spend from the shared budget
    # (T11), and fall back instead of refusing when it is used up.
    if model_quota.try_spend(user.id, COST_COMPARE) is not None:
        return HintOut(flag_id=flag.id, nudge=fallback_hint(label, flag.status),
                       location=location, source="fallback")

    outcome = make_hint(
        client, label=label, status=flag.status, student_quote=flag.student_quote,
        passages=passages,
    )
    log.info("hint: flag=%d source=%s issues=%d", flag.id, outcome.source, len(outcome.issues))
    if outcome.source == "model":
        flag.hint = outcome.nudge
        db.commit()
    return HintOut(flag_id=flag.id, nudge=outcome.nudge, location=location,
                   source=outcome.source)
