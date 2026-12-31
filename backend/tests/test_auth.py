"""Sign-up, sign-in, sessions, rate limit and admin checks."""

from app.auth.deps import AdminUser
from app.auth.security import COOKIE_NAME, token_hash
from app.main import app
from app.models import ROLE_ADMIN, AuthSession, User

PASSWORD = "correct horse battery"


@app.get("/api/_test/admin-only")
def _admin_only(user: AdminUser) -> dict:
    return {"ok": True}


def register(client, email="ana@example.edu", password=PASSWORD):
    return client.post("/api/auth/register", json={"email": email, "password": password})


def test_register_signs_in_and_me_works(client):
    r = register(client, email="  Ana@Example.EDU ")
    assert r.status_code == 201
    assert r.json()["email"] == "ana@example.edu"
    assert r.json()["role"] == "student"
    set_cookie = r.headers["set-cookie"].lower()
    assert "httponly" in set_cookie and "samesite=lax" in set_cookie
    assert client.get("/api/auth/me").json()["email"] == "ana@example.edu"


def test_password_and_token_are_not_stored_in_plain_text(client, db_factory):
    register(client)
    token = client.cookies.get(COOKIE_NAME)
    db = db_factory()
    user = db.query(User).one()
    assert PASSWORD not in user.password_hash and user.password_hash.startswith("$argon2")
    session = db.query(AuthSession).one()
    assert session.token_hash == token_hash(token) and session.token_hash != token


def test_duplicate_email_is_rejected(client):
    register(client)
    client.cookies.clear()
    r = register(client, email="ANA@example.edu")
    assert r.status_code == 409


def test_bad_email_and_short_password_are_rejected_without_echo(client):
    r = register(client, email="not-an-email<script>")
    assert r.status_code == 422 and "<script>" not in r.text
    r = register(client, password="short")
    assert r.status_code == 422


def test_login_logout_cycle(client):
    register(client)
    client.cookies.clear()
    assert client.get("/api/auth/me").status_code == 401
    r = client.post("/api/auth/login", json={"email": "ana@example.edu", "password": PASSWORD})
    assert r.status_code == 200
    assert client.get("/api/auth/me").status_code == 200
    assert client.post("/api/auth/logout").status_code == 204
    assert client.get("/api/auth/me").status_code == 401


def test_logout_revokes_the_session_server_side(client):
    register(client)
    token = client.cookies.get(COOKIE_NAME)
    client.post("/api/auth/logout")
    client.cookies.set(COOKIE_NAME, token)  # replay the old cookie
    assert client.get("/api/auth/me").status_code == 401


def test_wrong_password_and_unknown_email_look_the_same(client):
    register(client)
    client.cookies.clear()
    a = client.post("/api/auth/login", json={"email": "ana@example.edu", "password": "wrong-pass"})
    b = client.post("/api/auth/login", json={"email": "bob@example.edu", "password": "wrong-pass"})
    assert a.status_code == b.status_code == 401
    assert a.json() == b.json()


def test_login_is_rate_limited(client):
    register(client)
    client.cookies.clear()
    bad = {"email": "ana@example.edu", "password": "wrong-pass"}
    for _ in range(5):
        assert client.post("/api/auth/login", json=bad).status_code == 401
    good = {"email": "ana@example.edu", "password": PASSWORD}
    assert client.post("/api/auth/login", json=good).status_code == 429


def test_forged_cookie_is_rejected(client):
    client.cookies.set(COOKIE_NAME, "made-up-token")
    assert client.get("/api/auth/me").status_code == 401


def test_admin_route_needs_admin_role(client, db_factory):
    register(client)
    assert client.get("/api/_test/admin-only").status_code == 403
    db = db_factory()
    user = db.query(User).one()
    user.role = ROLE_ADMIN
    db.commit()
    assert client.get("/api/_test/admin-only").status_code == 200


def test_validation_errors_do_not_echo_the_password(client):
    long_password = "hunter2-" * 20  # over the 128-character limit
    r = client.post("/api/auth/register",
                    json={"email": "ana@example.edu", "password": long_password})
    assert r.status_code == 422
    assert "hunter2" not in r.text
    assert r.json()["detail"][0]["loc"] == ["body", "password"]
