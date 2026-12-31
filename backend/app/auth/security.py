"""Password hashing, session tokens and cookie settings (threat model T8)."""

import hashlib
import os
import secrets
from datetime import UTC, datetime, timedelta

from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError

COOKIE_NAME = "md_session"
SESSION_DAYS = 7

_hasher = PasswordHasher()  # Argon2id with the library's safe defaults

# Verified when the email is unknown, so a wrong email takes as long as a
# wrong password and response time does not reveal which emails exist.
_DUMMY_HASH = _hasher.hash("not-a-real-password")


def hash_password(password: str) -> str:
    return _hasher.hash(password)


def verify_password(password_hash: str | None, password: str) -> bool:
    """Constant-effort check; never raises."""
    try:
        return _hasher.verify(password_hash or _DUMMY_HASH, password) and bool(password_hash)
    except (VerificationError, InvalidHashError):
        return False


def new_session_token() -> str:
    """A random token for the cookie (256 bits)."""
    return secrets.token_urlsafe(32)


def token_hash(token: str) -> str:
    """What we store in the database instead of the token itself."""
    return hashlib.sha256(token.encode()).hexdigest()


def utcnow() -> datetime:
    """Naive UTC, to match MySQL DATETIME columns."""
    return datetime.now(UTC).replace(tzinfo=None)


def session_expiry() -> datetime:
    return utcnow() + timedelta(days=SESSION_DAYS)


def cookie_secure() -> bool:
    """Send the cookie over HTTPS only. Set COOKIE_SECURE=false only while a
    deployment has no HTTPS yet (and for local http://localhost)."""
    return os.getenv("COOKIE_SECURE", "true").strip().lower() != "false"
