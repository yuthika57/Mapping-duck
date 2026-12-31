"""FastAPI dependencies for other routers.

    from app.auth.deps import AdminUser, CurrentUser, DbSession

    @router.get("/api/courses")
    def list_courses(user: CurrentUser, db: DbSession):
        # scope EVERY query by user.id (threat model: cross-user access)
        ...
"""

from typing import Annotated

from fastapi import Cookie, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.auth.security import COOKIE_NAME, token_hash, utcnow
from app.db import get_session
from app.models import ROLE_ADMIN, AuthSession, User

_NOT_SIGNED_IN = HTTPException(status.HTTP_401_UNAUTHORIZED, detail="Please sign in.")


DbSession = Annotated[Session, Depends(get_session)]
SessionCookie = Annotated[str | None, Cookie(alias=COOKIE_NAME)]


def current_user(db: DbSession, md_session: SessionCookie = None) -> User:
    """The signed-in user, or 401."""
    if not md_session:
        raise _NOT_SIGNED_IN
    row = db.scalar(select(AuthSession).where(AuthSession.token_hash == token_hash(md_session)))
    if row is None or row.expires_at <= utcnow():
        raise _NOT_SIGNED_IN
    return row.user


CurrentUser = Annotated[User, Depends(current_user)]


def require_admin(user: CurrentUser) -> User:
    """The signed-in admin, or 403."""
    if user.role != ROLE_ADMIN:
        raise HTTPException(status.HTTP_403_FORBIDDEN, detail="You do not have access to this page.")
    return user


AdminUser = Annotated[User, Depends(require_admin)]
