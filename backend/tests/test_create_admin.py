"""The create_admin script: making a new admin or promoting an account,
without a real database or terminal."""

import pytest

from app.auth.security import verify_password
from app.models import ROLE_ADMIN, ROLE_STUDENT, User
from app.scripts import create_admin

PASSWORD = "correct horse battery"


@pytest.fixture
def run(db_factory, monkeypatch, capsys):
    """run(*args, password=...) -> (exit code, stdout, stderr)."""
    monkeypatch.setattr(create_admin, "get_engine", lambda: None)

    def session():
        yield db_factory()

    monkeypatch.setattr(create_admin, "get_session", session)

    def _run(*args, password=PASSWORD):
        asked = []

        def fake_getpass(prompt):
            asked.append(prompt)
            return password

        monkeypatch.setattr(create_admin.getpass, "getpass", fake_getpass)
        monkeypatch.setattr(create_admin.sys, "argv", ["create_admin", *args])
        code = create_admin.main()
        out = capsys.readouterr()
        return code, out.out, out.err, asked

    return _run


def test_usage_without_an_email(run):
    code, _, err, asked = run()
    assert code == 2 and "usage" in err and asked == []


def test_usage_with_too_many_arguments(run):
    code, _, err, _ = run("a@example.edu", "extra")
    assert code == 2 and "usage" in err


def test_creates_a_new_admin_with_a_hashed_password(run, db_factory):
    code, out, _, asked = run("  Boss@Example.EDU ")
    assert code == 0 and "ready" in out and len(asked) == 1
    user = db_factory().query(User).one()
    assert user.email == "boss@example.edu" and user.role == ROLE_ADMIN
    assert PASSWORD not in user.password_hash
    assert verify_password(user.password_hash, PASSWORD)


def test_short_password_creates_nothing(run, db_factory):
    code, _, err, _ = run("boss@example.edu", password="short")
    assert code == 1 and "too short" in err.lower()
    assert db_factory().query(User).count() == 0


def test_promotes_an_existing_account_without_asking_for_a_password(run, db_factory):
    db = db_factory()
    db.add(User(email="ana@example.edu", password_hash="kept", role=ROLE_STUDENT))
    db.commit()
    code, _, _, asked = run("ana@example.edu")
    assert code == 0 and asked == []
    db.expire_all()
    user = db.query(User).one()
    assert user.role == ROLE_ADMIN and user.password_hash == "kept"


def test_running_twice_is_harmless(run, db_factory):
    assert run("boss@example.edu")[0] == 0
    assert run("boss@example.edu")[0] == 0
    assert db_factory().query(User).count() == 1


def test_the_password_never_appears_in_the_output(run):
    _, out, err, _ = run("boss@example.edu")
    assert PASSWORD not in out and PASSWORD not in err
