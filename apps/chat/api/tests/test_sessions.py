from conftest import COOKIE, CREDENTIALS, client_for, login, make_app, sql


def test_session_sets_secure_cookie_and_me_returns_session(db):
    with client_for(make_app(db)) as client:
        response = client.post("/api/session", json=CREDENTIALS)
        assert response.status_code == 201
        cookie = response.headers["set-cookie"]
        assert cookie.startswith("__Host-vc_session=")
        assert "max-age=604800" in cookie.lower()
        assert "domain=" not in cookie.lower()
        for flag in ("HttpOnly", "Secure", "SameSite=lax", "Path=/"):
            assert flag.lower() in cookie.lower()
        body = response.json()
        token = response.cookies.get(COOKIE)
        client.cookies.clear()

        me = client.get("/api/me", headers={"Cookie": f"{COOKIE}={token}"})
        assert me.status_code == 200
        assert me.json() == body
        stored = sql(db, "SELECT token_hash FROM sessions")
        assert stored and stored[0][0] != token


def test_wrong_password_origin_and_missing_session(db):
    with client_for(make_app(db)) as client:
        wrong = client.post("/api/session", json={**CREDENTIALS, "password": CREDENTIALS["password"] + " "})
        assert wrong.status_code == 401
        assert wrong.json()["code"] == "invalid_credentials"

        foreign = client.post("/api/session", json=CREDENTIALS, headers={"Origin": "https://evil.test"})
        assert foreign.status_code == 403
        assert foreign.json()["code"] == "csrf_failed"

        anonymous = client.get("/api/me")
        assert anonymous.status_code == 401
        assert anonymous.json()["code"] == "unauthorized"
        assert set(anonymous.json()) == {"code", "message", "retryable", "operation_id"}

        extra = client.post("/api/session", json={**CREDENTIALS, "admin": True})
        assert extra.status_code == 422
        assert extra.json()["code"] == "validation_error"


def test_mutation_requires_csrf_token_and_origin(db):
    with client_for(make_app(db)) as client:
        user = login(client)
        cookie = {"Cookie": f"{COOKIE}={user.token}"}
        missing = client.post("/api/conversations", json={"title": None}, headers=cookie)
        assert missing.status_code == 403
        assert missing.json()["code"] == "csrf_failed"

        foreign = client.post(
            "/api/conversations",
            json={"title": None},
            headers={**cookie, "X-CSRF-Token": user.csrf, "Origin": "https://evil.test"},
        )
        assert foreign.status_code == 403

        ok = client.post("/api/conversations", json={"title": None}, headers={**cookie, "X-CSRF-Token": user.csrf})
        assert ok.status_code == 201


def test_expired_session_is_rejected(db):
    with client_for(make_app(db)) as client:
        user = login(client)
        sql(db, "UPDATE sessions SET expires_at = now() - interval '1 minute'")
        assert user.get("/api/me").status_code == 401


def test_version_is_not_cached_and_health_is_ready(db):
    with client_for(make_app(db)) as client:
        assert client.get("/api/version").headers["cache-control"] == "no-store"
        assert client.get("/healthz").json() == {"status": "ok"}


def test_logout_ends_session_and_old_credentials_stop_working(db):
    with client_for(make_app(db)) as client:
        user = login(client)
        assert user.get("/api/conversations").status_code == 200

        response = user.post("/api/logout")
        assert response.status_code == 200
        assert response.json() == {}

        assert user.get("/api/conversations").status_code == 401
        assert user.get("/api/me").status_code == 401
        assert sql(db, "SELECT count(*) FROM sessions")[0][0] == 0


def test_logout_without_session_is_unauthorized(db):
    with client_for(make_app(db)) as client:
        anonymous = client.post("/api/logout")
        assert anonymous.status_code == 401
        assert anonymous.json()["code"] == "unauthorized"

        user = login(client)
        user.post("/api/logout")
        again = user.post("/api/logout")
        assert again.status_code == 401


def test_logout_requires_csrf_token(db):
    with client_for(make_app(db)) as client:
        user = login(client)
        missing = client.post("/api/logout", headers={"Cookie": f"{COOKIE}={user.token}"})
        assert missing.status_code == 403
        assert user.get("/api/me").status_code == 200
