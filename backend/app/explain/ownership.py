"""Flags inherit ownership from their saved explanation, never a map share."""

from fastapi import HTTPException, status
from sqlalchemy import select

from app.auth.deps import DbSession
from app.models import Explanation, ExplanationFlag


def own_flag(db: DbSession, user_id: int, flag_id: int) -> ExplanationFlag:
    flag = db.scalar(
        select(ExplanationFlag)
        .join(Explanation, ExplanationFlag.explanation_id == Explanation.id)
        .where(ExplanationFlag.id == flag_id, Explanation.user_id == user_id)
    )
    if flag is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Finding not found.")
    return flag
