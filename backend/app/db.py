"""Database connection shared by the whole backend.

DATABASE_URL comes from the environment (see .env.template). The engine is
created lazily, so importing this module never needs a running database
(the unit tests import the app without MySQL).
"""

import os

from sqlalchemy import create_engine, text
from sqlalchemy.engine import Engine
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import DeclarativeBase, sessionmaker


class Base(DeclarativeBase):
    """Base class for every table. Alembic reads Base.metadata."""


_engine: Engine | None = None
_session_factory: sessionmaker | None = None


def get_engine() -> Engine:
    """Create the engine on first use and reuse it afterwards."""
    global _engine, _session_factory
    if _engine is None:
        url = os.environ.get("DATABASE_URL", "")
        if not url:
            raise RuntimeError("DATABASE_URL is not set")
        # pool_pre_ping drops dead connections after MySQL restarts.
        _engine = create_engine(url, pool_pre_ping=True)
        _session_factory = sessionmaker(bind=_engine)
    return _engine


def get_session():
    """FastAPI dependency: one session per request, always closed."""
    get_engine()
    session = _session_factory()
    try:
        yield session
    finally:
        session.close()


def database_is_up() -> bool:
    """True when a trivial query succeeds. Never raises."""
    try:
        with get_engine().connect() as conn:
            conn.execute(text("SELECT 1"))
        return True
    except (SQLAlchemyError, RuntimeError):
        # RuntimeError: DATABASE_URL missing; SQLAlchemyError: MySQL down.
        return False
