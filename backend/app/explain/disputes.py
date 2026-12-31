"""An owner can exclude a saved flag from progress without changing its evidence."""

import logging

from fastapi import APIRouter
from sqlalchemy import update

from app.auth.deps import CurrentUser, DbSession
from app.auth.security import utcnow
from app.explain.ownership import own_flag
from app.explain.router import ExplanationOut, _explanation_out, _own_explanation
from app.models import ExplanationFlag

log = logging.getLogger(__name__)
router = APIRouter(prefix="/api", tags=["explain"])


@router.post("/flags/{flag_id}/dispute", response_model=ExplanationOut)
def dispute_flag(flag_id: int, user: CurrentUser, db: DbSession) -> ExplanationOut:
    flag = own_flag(db, user.id, flag_id)
    explanation_id = flag.explanation_id
    # Conditional SQL, rather than a read/assign, preserves the first timestamp
    # when two requests race. The original judgment and evidence remain intact.
    result = db.execute(
        update(ExplanationFlag)
        .where(ExplanationFlag.id == flag.id, ExplanationFlag.disputed_at.is_(None))
        .values(disputed_at=utcnow())
    )
    db.commit()
    db.expire_all()
    # Read the whole current explanation after commit, including another flag
    # disputed concurrently. A course/map deleted in the meantime answers 404.
    record = _own_explanation(db, user.id, explanation_id)
    if result.rowcount:
        log.info("flag disputed: flag=%d", flag_id)
    return _explanation_out(record)
