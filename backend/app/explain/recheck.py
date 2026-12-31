"""POST /api/courses/{course_id}/recheck: after a re-upload, check the
"not covered" flags again against the new materials.

A concept is rechecked when its latest flag is `not_covered` and that flag
came from an older map: the materials then had nothing on it, and the
student has since uploaded files and rebuilt the map. The student's own
explanation is compared again, on the newest map, with only those concepts
as the topic. The result is saved as a new explanation, so a concept the new
files cover turns green, red or gray, and red and gray ones go into the
notebook (it reads the latest flag).

Concepts are matched by label, as in the notebook. Disputed flags are left
out. Each source explanation costs one compare against the same per-user
limits as Compare (threat model T11), at most MAX_RECHECKS per request.
Every query is scoped to the signed-in user (T6); logs hold counts only (T14).
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
from sqlalchemy import select

from app.ai import ModelError, ModelUnavailableError
from app.ai.compare import compare_explanation
from app.auth.deps import CurrentUser, DbSession
from app.auth.ratelimit import COST_COMPARE, model_quota, spend_model_quota
from app.explain.router import (
    Embedder,
    ExplanationSummaryOut,
    _rank_passages,
    _summary_out,
    compare_limiter,
    save_explanation,
    stored_concept_map,
    stored_follow_up,
)
from app.maps.router import ModelClientDep, map_current_hash, map_passages
from app.models import CourseMap, Explanation, ExplanationFlag
from app.notebook.service import concept_key
from app.uploads.router import _own_course

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["explain"])

MAX_RECHECKS = 5  # source explanations compared again per request


class RecheckOut(BaseModel):
    course_id: int
    map_id: int  # the newest map, which the new explanations are on
    concept_count: int  # concepts rechecked in this request
    skipped_count: int  # not-covered concepts with no node on the newest map
    remaining_count: int  # source explanations left for another request
    explanations: list[ExplanationSummaryOut]  # the new ones, newest source first


@dataclass
class _Source:
    explanation: Explanation
    keys: list[str] = field(default_factory=list)  # node keys on the newest map


def _sources(db: DbSession, user_id: int, course_id: int, newest: CourseMap):
    """The explanations to compare again, newest first, and how many
    not-covered concepts have no node on the newest map."""
    rows = db.execute(
        select(ExplanationFlag, Explanation)
        .join(Explanation, ExplanationFlag.explanation_id == Explanation.id)
        .where(Explanation.user_id == user_id, Explanation.course_id == course_id,
               ExplanationFlag.disputed_at.is_(None))
        .order_by(Explanation.created_at, Explanation.id, ExplanationFlag.id)
    ).all()
    latest: dict[str, tuple[ExplanationFlag, Explanation]] = {}
    for flag, explanation in rows:  # in time order, so the last one wins
        latest[concept_key(flag.node.label)] = (flag, explanation)

    on_map = {concept_key(n.label): n.key for n in newest.nodes}
    sources: dict[int, _Source] = {}
    skipped = 0
    for key, (flag, explanation) in latest.items():
        if flag.status != "not_covered" or explanation.map_id == newest.id:
            continue  # judged already, or already checked on these materials
        if key not in on_map:
            skipped += 1
            continue
        source = sources.setdefault(explanation.id, _Source(explanation))
        source.keys.append(on_map[key])
    ordered = sorted(sources.values(), key=lambda s: s.explanation.id, reverse=True)
    return ordered, skipped


@router.post("/courses/{course_id}/recheck", response_model=RecheckOut)
def recheck(
    course_id: int,
    user: CurrentUser,
    db: DbSession,
    client: ModelClientDep,
    embedder: Embedder,
) -> RecheckOut:
    """Compare earlier explanations again where the duck had found nothing
    in the materials, now that the map was rebuilt from new files."""
    _own_course(db, user.id, course_id)
    newest = db.scalar(
        select(CourseMap)
        .where(CourseMap.user_id == user.id, CourseMap.course_id == course_id)
        .order_by(CourseMap.id.desc())
        .limit(1)
    )
    if newest is None:
        raise HTTPException(409, "Build a map for this course first.")
    if newest.passages_hash != map_current_hash(db, newest):
        raise HTTPException(
            409, "Your files changed since the last map. Rebuild the map, then check again."
        )

    sources, skipped = _sources(db, user.id, course_id, newest)
    batch = sources[:MAX_RECHECKS]
    passages = map_passages(db, newest)  # only the files the map was built from
    concept_map = stored_concept_map(newest)
    limit_key = f"user:{user.id}"
    created: list[Explanation] = []

    for source in batch:
        if compare_limiter.blocked(limit_key):
            raise HTTPException(
                429, "You have checked a lot of explanations in a short time. "
                     "Take a break and try again in a few minutes.",
            )
        spend_model_quota(user.id, COST_COMPARE)
        text = source.explanation.text
        ranked = _rank_passages(db, embedder, user.id, course_id, passages, text)
        try:
            outcome = compare_explanation(
                client, passages=ranked, concept_map=concept_map,
                explanation=text, topic_node_ids=source.keys,
                follow_up=stored_follow_up(source.explanation),
            )
        except ValueError:
            # Raised before any model call (e.g. text over a size cap). This
            # source cannot be rechecked; skip it.
            model_quota.refund(user.id, COST_COMPARE)
            continue
        except ModelUnavailableError:
            # Explanations already rechecked are saved; the rest wait.
            compare_limiter.record_failure(limit_key)
            raise HTTPException(
                503, "The duck could not reach the AI right now. Try the check again in a minute.",
            ) from None
        except ModelError:
            compare_limiter.record_failure(limit_key)
            raise HTTPException(
                502, "The AI gave an answer we could not check. Try the check again.",
            ) from None
        compare_limiter.record_failure(limit_key)  # one model call
        created.append(save_explanation(
            db, user.id, newest, source.keys, text, outcome,
            stored_follow_up(source.explanation),
        ))

    log.info(
        "recheck done: course=%d map=%d sources=%d concepts=%d skipped=%d remaining=%d",
        course_id, newest.id, len(created), sum(len(s.keys) for s in batch), skipped,
        len(sources) - len(batch),
    )
    return RecheckOut(
        course_id=course_id, map_id=newest.id,
        concept_count=sum(len(s.keys) for s in batch), skipped_count=skipped,
        remaining_count=len(sources) - len(batch),
        explanations=[_summary_out(e) for e in created],
    )
