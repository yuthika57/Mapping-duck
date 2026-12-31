"""Sign-up, sign-in, sign-out and "who am I".

Error messages are fixed text and never echo what the user typed.
"""

import re
from typing import Literal

from fastapi import APIRouter, HTTPException, Request, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.auth.deps import CurrentUser, DbSession, SessionCookie
from app.auth.ratelimit import login_limiter
from app.auth.security import (
    COOKIE_NAME,
    SESSION_DAYS,
    cookie_secure,
    hash_password,
    new_session_token,
    session_expiry,
    token_hash,
    utcnow,
    verify_password,
)
from app.models import ROLE_STUDENT, AuthSession, User

router = APIRouter(prefix="/api/auth", tags=["auth"])

_EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
MIN_PASSWORD = 8


class Credentials(BaseModel):
    email: str = Field(max_length=255)
    password: str = Field(max_length=128)


class RegisterIn(Credentials):
    # A study partner or TA signs up as a viewer. Admin is never self-chosen
    # (app/scripts/create_admin.py).
    role: Literal["student", "viewer"] = ROLE_STUDENT


class UserOut(BaseModel):
    id: int
    email: str
    role: str


def _out(user: User) -> UserOut:
    return UserOut(id=user.id, email=user.email, role=user.role)


def _start_session(db: Session, response: Response, user: User) -> None:
    token = new_session_token()
    db.add(AuthSession(token_hash=token_hash(token), user_id=user.id,
                       created_at=utcnow(), expires_at=session_expiry()))
    # Drop this user's expired sessions while we are here.
    db.execute(delete(AuthSession).where(AuthSession.user_id == user.id,
                                         AuthSession.expires_at <= utcnow()))
    db.commit()
    response.set_cookie(
        COOKIE_NAME, token,
        max_age=SESSION_DAYS * 24 * 3600,
        httponly=True, secure=cookie_secure(), samesite="lax", path="/",
    )


@router.post("/register", response_model=UserOut, status_code=status.HTTP_201_CREATED)
def register(body: RegisterIn, response: Response, db: DbSession) -> UserOut:
    email = body.email.strip().lower()
    if not _EMAIL.match(email):
        raise HTTPException(422, "Enter a valid email address.")
    if len(body.password) < MIN_PASSWORD:
        raise HTTPException(422,
                            f"Use a password of at least {MIN_PASSWORD} characters.")
    user = User(email=email, password_hash=hash_password(body.password), role=body.role)
    db.add(user)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(status.HTTP_409_CONFLICT,
                            "An account with this email already exists.") from None
    db.refresh(user)
    _start_session(db, response, user)
    return _out(user)


@router.post("/login", response_model=UserOut)
def login(body: Credentials, request: Request, response: Response, db: DbSession) -> UserOut:
    email = body.email.strip().lower()
    ip = request.client.host if request.client else "unknown"
    keys = (f"email:{email}", f"ip:{ip}")
    if login_limiter.blocked(*keys):
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS,
                            "Too many sign-in attempts. Try again in 15 minutes.")
    user = db.scalar(select(User).where(User.email == email))
    if not verify_password(user.password_hash if user else None, body.password) or user is None:
        login_limiter.record_failure(*keys)
        # Same message for an unknown email and a wrong password.
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Wrong email or password.")
    login_limiter.reset(f"email:{email}")
    _start_session(db, response, user)
    return _out(user)


@router.post("/logout", status_code=status.HTTP_204_NO_CONTENT)
def logout(response: Response, db: DbSession, md_session: SessionCookie = None) -> Response:
    if md_session:
        db.execute(delete(AuthSession).where(AuthSession.token_hash == token_hash(md_session)))
        db.commit()
    response.delete_cookie(COOKIE_NAME, path="/", httponly=True,
                           secure=cookie_secure(), samesite="lax")
    response.status_code = status.HTTP_204_NO_CONTENT
    return response


@router.get("/me", response_model=UserOut)
def me(user: CurrentUser) -> UserOut:
    return _out(user)
