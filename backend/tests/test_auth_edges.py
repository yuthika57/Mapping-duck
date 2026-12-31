"""Edge cases for sign-in, sessions and the sign-in rate limiter (threat model T8)."""

from datetime import timedelta

import pytest

from app.auth.ratelimit import LoginRateLimiter
from app.auth.security import (
    COOKIE_NAME,
    SESSION_DAYS,
    cookie_secure,
    hash_password,
    new_session_token,
    token_hash,
    utcnow,
    verify_password,
)
from app.models import AuthSession, User

PASSWORD = "correct horse battery"


def register(client, email="ana@example.edu", password=PASSWORD, **extra):
    return client.post("/api/auth/register",
                       json={"email": email, "password": password, **extra})


def login(client, email="ana@example.edu", password=PASSWORD):
    return client.post("/api/auth/login", json={"email": email, "password": password})


class FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


# --- Rate limiter, on its own -------------------------------------------------


def test_limiter_blocks_after_max_failures_and_frees_after_the_window():
    clock = FakeClock()
    limiter = LoginRateLimiter(max_failures=3, window=60, clock=clock)
    for _ in range(2):
        limiter.record_failure("email:a")
    assert not limiter.blocked("email:a")
    limiter.record_failure("email:a")
    assert limiter.blocked("email:a")
    clock.now += 61
    assert not limiter.blocked("email:a")


def test_limiter_counts_keys_separately():
    limiter = LoginRateLimiter(max_failures=2, window=60, clock=FakeClock())
    limiter.record_failure("email:a", "ip:1")
    limiter.record_failure("email:b", "ip:1")
    assert limiter.blocked("ip:1")
    assert not limiter.blocked("email:a")
    assert not limiter.blocked("email:b")
    # Blocked if any one key is over the limit.
    assert limiter.blocked("email:c", "ip:1")


def test_limiter_reset_clears_only_the_given_key():
    limiter = LoginRateLimiter(max_failures=1, window=60, clock=FakeClock())
    limiter.record_failure("email:a", "ip:1")
    limiter.reset("email:a")
    assert not limiter.blocked("email:a")
    assert limiter.blocked("ip:1")


def test_limiter_failures_age_out_one_by_one():
    clock = FakeClock()
    limiter = LoginRateLimiter(max_failures=2, window=60, clock=clock)
    limiter.record_failure("k")
    clock.now += 30
    limiter.record_failure("k")
    assert limiter.blocked("k")
    clock.now += 31  # the first failure is now older than the window
    assert not limiter.blocked("k")
    clock.now += 30  # and now the second one too
    assert limiter._recent("k") == type(limiter._recent("k"))()


# --- Password and token helpers ---------------------------------------------------


def test_verify_password_never_raises_on_bad_input():
    good = hash_password(PASSWORD)
    assert verify_password(good, PASSWORD)
    assert not verify_password(good, "wrong")
    assert not verify_password(None, PASSWORD)
    assert not verify_password("not-a-hash", PASSWORD)
    assert not verify_password("", PASSWORD)


def test_same_password_hashes_differently_each_time():
    a, b = hash_password(PASSWORD), hash_password(PASSWORD)
    assert a != b
    assert verify_password(a, PASSWORD) and verify_password(b, PASSWORD)


def test_session_tokens_are_long_random_and_hashed():
    tokens = {new_session_token() for _ in range(50)}
    assert len(tokens) == 50
    assert all(len(t) >= 43 for t in tokens)  # 32 random bytes, base64
    t = next(iter(tokens))
    assert token_hash(t) == token_hash(t)
    assert len(token_hash(t)) == 64 and t not in token_hash(t)


def test_utcnow_is_naive_for_mysql():
    assert utcnow().tzinfo is None


@pytest.mark.parametrize("value, secure", [
    (None, True), ("true", True), ("TRUE", True), ("1", True),
    ("false", False), (" False ", False), ("FALSE", False),
])
def test_cookie_secure_defaults_to_on(monkeypatch, value, secure):
    if value is None:
        monkeypatch.delenv("COOKIE_SECURE", raising=False)
    else:
        monkeypatch.setenv("COOKIE_SECURE", value)
    assert cookie_secure() is secure


# --- Through the API -------------------------------------------------------------


def test_cookie_lasts_for_the_session_length(client):
    r = register(client)
    assert f"max-age={SESSION_DAYS * 24 * 3600}" in r.headers["set-cookie"].lower()
    assert "path=/" in r.headers["set-cookie"].lower()


def test_register_as_viewer_and_admin_is_refused(client):
    r = register(client, role="viewer")
    assert r.status_code == 201 and r.json()["role"] == "viewer"
    client.cookies.clear()
    r = register(client, email="eve@example.edu", role="admin")
    assert r.status_code == 422


@pytest.mark.parametrize("email", [
    "", "plain", "a@b", "a b@example.edu", "@example.edu", "ana@", "ana@@example.edu",
])
def test_malformed_emails_are_rejected(client, email):
    assert register(client, email=email).status_code == 422


def test_password_of_exactly_eight_characters_is_accepted(client):
    assert register(client, password="x" * 7).status_code == 422
    assert register(client, password="x" * 8).status_code == 201


def test_login_ignores_case_and_spaces_in_the_email(client):
    register(client)
    client.cookies.clear()
    assert login(client, email="  ANA@Example.edu ").status_code == 200


def test_expired_session_is_refused(client, db_factory):
    register(client)
    db = db_factory()
    row = db.query(AuthSession).one()
    row.expires_at = utcnow() - timedelta(seconds=1)
    db.commit()
    assert client.get("/api/auth/me").status_code == 401


def test_signing_in_clears_this_users_expired_sessions(client, db_factory):
    register(client)
    db = db_factory()
    old = db.query(AuthSession).one()
    old.expires_at = utcnow() - timedelta(days=1)
    db.commit()
    client.cookies.clear()
    assert login(client).status_code == 200
    db.expire_all()
    rows = db.query(AuthSession).all()
    assert len(rows) == 1 and rows[0].expires_at > utcnow()


def test_each_sign_in_gets_its_own_session(client, db_factory):
    register(client)
    first = client.cookies.get(COOKIE_NAME)
    client.cookies.clear()
    login(client)
    second = client.cookies.get(COOKIE_NAME)
    assert first != second
    assert db_factory().query(AuthSession).count() == 2
    # Signing out of one device leaves the other signed in.
    client.post("/api/auth/logout")
    client.cookies.set(COOKIE_NAME, first)
    assert client.get("/api/auth/me").status_code == 200


def test_logout_without_a_cookie_is_fine(client):
    assert client.post("/api/auth/logout").status_code == 204


def test_a_good_sign_in_resets_the_email_count_but_not_the_ip_count(client):
    from app.auth.ratelimit import login_limiter

    register(client)
    client.cookies.clear()
    for _ in range(4):
        assert login(client, password="wrong-pass").status_code == 401
    assert login(client).status_code == 200
    assert login_limiter._recent("email:ana@example.edu") == type(
        login_limiter._recent("email:ana@example.edu"))()
    # The IP keeps its misses, so someone guessing many accounts from one
    # address cannot clear the count by signing in to their own account.
    client.cookies.clear()
    assert login(client, password="wrong-pass").status_code == 401
    assert login(client).status_code == 429


def test_rate_limit_message_does_not_say_whether_the_email_exists(client):
    for _ in range(5):
        login(client, email="nobody@example.edu", password="wrong-pass")
    r = login(client, email="nobody@example.edu", password="wrong-pass")
    assert r.status_code == 429
    assert "nobody" not in r.text


def test_deleting_a_user_row_ends_the_session(client, db_factory):
    register(client)
    db = db_factory()
    db.query(AuthSession).delete()
    db.query(User).delete()
    db.commit()
    assert client.get("/api/auth/me").status_code == 401
