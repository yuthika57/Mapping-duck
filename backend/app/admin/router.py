"""Admin review exposes counts and dispute metadata, never student content."""

import base64
import binascii
import json
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, ConfigDict
from sqlalchemy import and_, case, func, or_, select

from app.ai import FlagStatus
from app.auth.deps import AdminUser, DbSession
from app.models import FLAG_STATUSES, ExplanationFlag, MapNode

router = APIRouter(prefix="/api/admin", tags=["admin"])


class DisputeMetadataOut(BaseModel):
    model_config = ConfigDict(extra="forbid")

    flag_id: int
    original_status: FlagStatus
    disputed_at: datetime


class AdminReviewOut(BaseModel):
    model_config = ConfigDict(extra="forbid")

    flag_count: int
    disputed_count: int
    disputed_by_status: dict[FlagStatus, int]
    node_count: int
    check_this_count: int
    disputes: list[DisputeMetadataOut]
    next_cursor: str | None


def _cursor(at: datetime, flag_id: int) -> str:
    data = json.dumps({"at": at.isoformat(), "id": flag_id}, separators=(",", ":"))
    return base64.urlsafe_b64encode(data.encode()).decode().rstrip("=")


def _read_cursor(cursor: str) -> tuple[datetime, int]:
    try:
        data = json.loads(base64.b64decode(cursor + "=" * (-len(cursor) % 4),
                                         altchars=b"-_", validate=True))
        if not isinstance(data, dict) or set(data) != {"at", "id"}:
            raise ValueError
        if type(data["id"]) is not int or not 0 < data["id"] <= 2**63 - 1:
            raise ValueError
        if not isinstance(data["at"], str):
            raise TypeError
        at = datetime.fromisoformat(data["at"])
        if at.tzinfo is not None:
            raise ValueError  # stored timestamps are naive UTC
        return at, data["id"]
    except (ValueError, TypeError, binascii.Error, UnicodeDecodeError):
        raise HTTPException(422, "Invalid review cursor. Refresh the review and try again.") from None


@router.get("/review", response_model=AdminReviewOut)
def get_admin_review(
    user: AdminUser,
    db: DbSession,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    cursor: Annotated[str | None, Query(max_length=256)] = None,
) -> AdminReviewOut:
    position = _read_cursor(cursor) if cursor is not None else None
    disputed = ExplanationFlag.disputed_at.is_not(None)
    # Select only numeric columns/aggregates: no ORM or student-text serializer.
    counts = db.execute(select(
        func.count(ExplanationFlag.id),
        func.count(case((disputed, 1))),
        *[func.count(case((and_(disputed, ExplanationFlag.status == status), 1)))
          for status in FLAG_STATUSES],
    )).one()
    node_count, check_this_count = db.execute(select(
        func.count(MapNode.id), func.count(case((MapNode.check_this.is_(True), 1))),
    )).one()
    query = select(
        ExplanationFlag.id, ExplanationFlag.status, ExplanationFlag.disputed_at,
    ).where(disputed)
    if position is not None:
        at, flag_id = position
        query = query.where(or_(
            ExplanationFlag.disputed_at < at,
            and_(ExplanationFlag.disputed_at == at, ExplanationFlag.id < flag_id),
        ))
    rows = db.execute(query.order_by(
        ExplanationFlag.disputed_at.desc(), ExplanationFlag.id.desc(),
    ).limit(limit + 1)).all()
    page = rows[:limit]
    return AdminReviewOut(
        flag_count=counts[0], disputed_count=counts[1],
        disputed_by_status=dict(zip(FLAG_STATUSES, counts[2:], strict=True)),
        node_count=node_count, check_this_count=check_this_count,
        disputes=[DisputeMetadataOut(flag_id=r.id, original_status=r.status,
                                     disputed_at=r.disputed_at) for r in page],
        next_cursor=_cursor(page[-1].disputed_at, page[-1].id) if len(rows) > limit else None,
    )
