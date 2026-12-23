import asyncio
import json
import secrets
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

import psycopg
import pytest
from psycopg.conninfo import make_conninfo
from conftest import (
    COOKIE,
    CREDENTIALS,
    EXAMPLES,
    SCHEMA,
    TEST_DATABASE_URL,
    change_access,
    client_for,
    create_test_account,
    login,
    make_app,
    registry,
    runner,
    seed_run,
    seeded_user,
    sql,
    unavailable,
)

from app import auth, events, passwords
from app.errors import AppError
from app.login_limiter import SessionRateLimiter


def assert_unavailable(response):
    assert response.status_code == 503
    assert response.json()["code"] == "access_unavailable"
    assert response.json()["retryable"] is True
    assert "set-cookie" not in response.headers


def test_parallel_first_logins_share_profile_only(db, monkeypatch):
    barrier = threading.Barrier(2)
    verify = auth.verify_password

    def simultaneous(*args):
        barrier.wait(timeout=5)
        return verify(*args)

    monkeypatch.setattr(auth, "verify_password", simultaneous)
    with client_for(make_app(db)) as client, ThreadPoolExecutor(2) as pool:
        responses = list(pool.map(lambda _: client.post("/api/session", json=CREDENTIALS), range(2)))
        assert [r.status_code for r in responses] == [201, 201]
        assert len({r.cookies[COOKIE] for r in responses}) == 2
        assert len({r.json()["csrf_token"] for r in responses}) == 2
        assert len({r.json()["user_id"] for r in responses}) == 1
        assert sql(db, "SELECT count(*) FROM users WHERE id <> account_id") == [(1,)]
        assert sql(db, "SELECT count(*) FROM sessions") == [(2,)]
        for response in responses:
            assert client.get("/api/me", headers={"Cookie": f"{COOKIE}={response.cookies[COOKIE]}"}).json() == response.json()


def test_repeat_login_and_session_replacement(db):
    with client_for(make_app(db)) as client:
        alice = login(client, "  MARIA ")
        conversation_id = alice.conversation()
        second = login(client, "maria")
        assert second.id == alice.id
        assert second.get("/api/conversations").json()["items"][0]["id"] == conversation_id
        assert alice.post("/api/logout").status_code == 200
        assert alice.get("/api/me").status_code == 401
        assert second.get("/api/me").status_code == 200
        assert second.post("/api/session", CREDENTIALS).status_code == 201
        assert second.get("/api/me").status_code == 401
        assert client.get("/api/me").json()["user_id"] == alice.id
        assert sql(db, "SELECT count(*) FROM sessions") == [(1,)]


def test_legacy_login_invalid_payload_and_foreign_origin_skip_registry(db):
    with client_for(make_app(db)) as client:
        old = {"code": secrets.token_hex(6)}
        assert client.post("/api/demo-session", json=old).status_code == 404
        for body in (old, {}, {"login": "maria"}, {"password": CREDENTIALS["password"]}, {**CREDENTIALS, "other": 1},
                     {**CREDENTIALS, "login": "x" * 65}, {**CREDENTIALS, "password": "x" * 129},
                     {**CREDENTIALS, "login": ""}, {**CREDENTIALS, "password": ""}):
            response = client.post("/api/session", json=body)
            assert response.status_code == 422
            assert response.json()["code"] == "validation_error"
        response = client.post("/api/session", json={}, headers={"Origin": "https://other.testserver"})
        assert response.status_code == 403
        assert registry("SELECT * FROM access.events") == []


def test_denials_have_same_work_and_public_response(db, monkeypatch):
    calls = []
    derive = passwords._derive

    def counted(password, salt):
        calls.append(salt)
        return derive(password, salt)

    monkeypatch.setattr(passwords, "_derive", counted)
    with client_for(make_app(db, trust_proxy_headers=True)) as client:
        responses = []
        for overrides in ({"login": "absent"}, {"login": "a\0b"}, {"password": CREDENTIALS["password"] + " "}):
            responses.append(client.post("/api/session", json={**CREDENTIALS, **overrides}))
        for state in ("suspended", "revoked"):
            change_access(state)
            responses.append(client.post("/api/session", json=CREDENTIALS))
        for response in responses:
            assert response.status_code == 401
            assert "set-cookie" not in response.headers
            assert response.headers == responses[0].headers
            error = response.json()
            assert error.pop("operation_id").startswith("op_")
            assert error == {"code": "invalid_credentials", "message": "Неверный логин или пароль.", "retryable": False}
    assert len(calls) == len(responses)
    assert calls[0] == calls[1] != calls[2] == calls[3] == calls[4]
    assert registry("SELECT reason, account_id IS NULL FROM access.events ORDER BY id") == [
        ("unknown_login", True), ("unknown_login", True), ("wrong_password", False),
        ("suspended", False), ("revoked", False),
    ]


def test_registry_log_only_contains_event_fields(db):
    address = "192.0.2.15"
    with client_for(make_app(db, trust_proxy_headers=True)) as client:
        client.headers["X-Forwarded-For"] = address
        unknown = "missing-user"
        assert client.post("/api/session", json={**CREDENTIALS, "login": unknown}).status_code == 401
        user = login(client, "maria")
        assert user.post("/api/logout").status_code == 200
        assert user.post("/api/logout").status_code == 401
        rows = [row for row, in registry("SELECT row_to_json(e) FROM access.events e ORDER BY id")]
        assert [r["event"] for r in rows] == ["login_denied", "login", "logout"]
        assert all(r["app"] == "chat" and r["environment"] == "stage" for r in rows)
        assert set(rows[0]) == {"id", "at", "app", "environment", "event", "account_id", "result", "reason"}
        for value in (address, unknown, user.token, user.csrf, CREDENTIALS["password"], EXAMPLES["verify"][0]["hash"]):
            assert value not in json.dumps(rows)


def test_version_change_during_hash_denies_login(db, monkeypatch):
    def reset(*args):
        registry("UPDATE access.accounts SET access_version = access_version + 1")
        return True

    monkeypatch.setattr(auth, "verify_password", reset)
    with client_for(make_app(db)) as client:
        assert client.post("/api/session", json=CREDENTIALS).status_code == 401
        assert registry("SELECT reason FROM access.events") == [("changed",)]
        assert sql(db, "SELECT count(*) FROM users") == [(0,)]


def test_status_cache_never_denies_login_or_skips_session(db, monkeypatch):
    app = make_app(db)
    with client_for(app) as client:
        first = login(client, "maria")
        change_access("suspended")
        assert client.post("/api/session", json=CREDENTIALS).status_code == 401
        change_access("active", 0)
        second = login(client, "maria")
        assert second.id == first.id
        assert first.get("/api/me").status_code == 401
        assert second.get("/api/me").status_code == 200
        assert sql(db, "SELECT access_version, suspension_seq FROM sessions ORDER BY access_version") == [(1, 0), (2, 1)]
        change_access("revoked")
        monkeypatch.setattr(auth, "STATUS_TTL", 0)
        assert second.get("/api/me").status_code == 401
        assert sql(db, "SELECT count(*) FROM sessions") == [(2,)]


def test_test_account_visibility_and_local_cookie(db):
    _, username, expires = create_test_account()
    body = {**CREDENTIALS, "login": username}
    prod = make_conninfo(db, user="chat_prod", options="-c search_path=chat_prod")
    sql(prod, SCHEMA.read_text(encoding="utf-8"))
    sql(prod, "TRUNCATE users CASCADE")
    with client_for(make_app(db, cookie_secure=False)) as client, client_for(make_app(prod)) as other:
        assert login(other, "maria").get("/api/me").status_code == 200
        denied = other.post("/api/session", json=body)
        assert denied.status_code == 401
        assert "set-cookie" not in denied.headers
        assert denied.json()["code"] == "invalid_credentials"
        assert registry("SELECT reason, account_id FROM access.events WHERE event = 'login_denied'") == [
            ("unknown_login", None)
        ]
        response = client.post("/api/session", json=body)
        assert response.status_code == 201
        assert "vc_session" in response.cookies
        assert "Secure" not in response.headers["set-cookie"]
        assert datetime.fromisoformat(response.json()["expires_at"]) == expires
        assert client.get("/api/me").status_code == 200
        assert client.post("/api/logout", headers={"X-CSRF-Token": response.json()["csrf_token"]}).status_code == 200


@pytest.mark.parametrize("reason", ["revoked", "expired"])
def test_test_account_loses_password_and_cookie_immediately(db, reason):
    account_id, username, expires = create_test_account()
    with client_for(make_app(db)) as client:
        user = login(client, username)
        assert sql(db, "SELECT expires_at FROM sessions") == [(expires,)]
        assert user.get("/api/me").status_code == 200
        if reason == "revoked":
            assert runner("SELECT access.revoke_test_user(%s)", (account_id,)) == [(True,)]
        else:
            registry("UPDATE access.accounts SET expires_at = now() WHERE id = %s", (account_id,))
        denied = user.get("/api/me")
        assert denied.status_code == 401
        assert denied.json()["code"] == "unauthorized"
        response = client.post("/api/session", json={**CREDENTIALS, "login": username})
        assert response.status_code == 401
        assert "set-cookie" not in response.headers
        assert response.json()["code"] == "invalid_credentials"
        assert registry("SELECT reason FROM access.events WHERE event = 'login_denied'") == [(reason,)]


def test_successful_test_logins_release_source_limit(db):
    with client_for(make_app(db)) as client:
        for _ in range(31):
            _, username, _ = create_test_account()
            login(client, username)
        for _ in range(5):
            response = client.post("/api/session", json={"login": username, "password": secrets.token_hex()})
            assert response.status_code == 401
        assert client.post("/api/session", json={**CREDENTIALS, "login": username}).status_code == 429


def test_outages_do_not_consume_attempts_or_remove_sessions(db):
    app = make_app(db)
    with client_for(app) as client:
        user = login(client, "maria")
        with unavailable("login_lookup"):
            for _ in range(6):
                assert_unavailable(client.post("/api/session", json=CREDENTIALS))
        with unavailable("login_finish"):
            assert_unavailable(client.post("/api/session", json=CREDENTIALS))
        with unavailable("account_status"):
            assert user.get("/api/me").status_code == 200
            app.state.access_cache.clear()
            assert_unavailable(user.get("/api/conversations"))
            assert_unavailable(user.get(f"/api/runs/{uuid.uuid4()}/events"))
            assert_unavailable(user.post("/api/logout"))
        assert user.get("/api/me").status_code == 200
        with unavailable("record_logout"):
            assert user.post("/api/logout").status_code == 200
        assert user.get("/api/me").status_code == 401


def test_login_event_is_committed_before_profile_and_logout_requires_delete(db):
    with client_for(make_app(db)) as client:
        user = login(client, "maria")
        sql(db, "ALTER TABLE sessions ADD CONSTRAINT stop_writes CHECK (false) NOT VALID")
        try:
            assert_unavailable(user.post("/api/session", CREDENTIALS))
        finally:
            sql(db, "ALTER TABLE sessions DROP CONSTRAINT stop_writes")
        assert registry("SELECT event FROM access.events ORDER BY id") == [("login",), ("login",)]
        assert user.get("/api/me").status_code == 200
        sql(db, "ALTER TABLE sessions RENAME TO offline")
        try:
            assert_unavailable(user.get("/api/me"))
            assert_unavailable(user.post("/api/logout"))
        finally:
            sql(db, "ALTER TABLE offline RENAME TO sessions")
        assert user.get("/api/me").status_code == 200


def test_registry_timeout_includes_query(db, monkeypatch):
    with client_for(make_app(db)) as client, psycopg.connect(TEST_DATABASE_URL) as conn:
        conn.execute("LOCK TABLE access.accounts IN ACCESS EXCLUSIVE MODE")
        monkeypatch.setattr(auth, "ACCESS_TIMEOUT", 0.2)
        assert_unavailable(client.post("/api/session", json=CREDENTIALS))
        conn.rollback()
        assert login(client, "maria").get("/api/me").status_code == 200


def test_deadline_does_not_wait_for_driver_cancellation(monkeypatch):
    monkeypatch.setattr(auth, "ACCESS_TIMEOUT", 0.05)

    async def check():
        release = asyncio.Event()
        finished = asyncio.Event()

        @auth.access_operation
        async def slow_query():
            try:
                await asyncio.Event().wait()
            finally:
                await release.wait()
                finished.set()

        try:
            with pytest.raises(AppError, match="access_unavailable"):
                await asyncio.wait_for(slow_query(), timeout=1)
            assert not finished.is_set()
        finally:
            release.set()
        await asyncio.wait_for(finished.wait(), timeout=1)

    asyncio.run(check())


def test_pool_and_password_wait_are_bounded(db, monkeypatch):
    app = make_app(db)
    with client_for(app) as client:
        user = login(client, "maria")
        monkeypatch.setattr(auth, "ACCESS_TIMEOUT", 0.2)
        monkeypatch.setattr(auth, "PASSWORD_WAIT", 0.05)
        pool = app.state.pool
        connections = [client.portal.call(pool.getconn) for _ in range(pool.max_size)]
        try:
            assert_unavailable(user.get("/api/me"))
            assert_unavailable(client.post("/api/session", json=CREDENTIALS))
        finally:
            for conn in connections:
                client.portal.call(pool.putconn, conn)
        with monkeypatch.context() as patch:
            patch.setattr(app.state, "password_slots", asyncio.Semaphore(0))
            for _ in range(6):
                assert_unavailable(client.post("/api/session", json=CREDENTIALS))
        assert login(client, "maria").id == user.id
        assert registry("SELECT event FROM access.events ORDER BY id") == [("login",), ("login",)]


def test_rate_limit_reserves_pending_attempts_and_expires(monkeypatch):
    limiter = SessionRateLimiter()
    now = time.monotonic()
    monkeypatch.setattr("app.login_limiter.time.monotonic", lambda: now)

    def occupy(count):
        with limiter.attempt("ip", "pair"):
            if count:
                occupy(count - 1)

    with pytest.raises(AppError) as error:
        occupy(5)
    assert error.value.retry_after == 1
    for i in range(30):
        with pytest.raises(AppError, match="invalid_credentials"), limiter.attempt("ip", str(i)):
            raise AppError("invalid_credentials")
    now += 899.1
    with pytest.raises(AppError) as error:
        occupy(0)
    assert error.value.retry_after == 1
    now += 1
    occupy(0)


def test_success_resets_pair_and_does_not_exhaust_source(db, monkeypatch):
    with client_for(make_app(db)) as client:
        monkeypatch.setattr(auth, "verify_password", lambda password, _: password == CREDENTIALS["password"])
        wrong = {"login": " MARIA ", "password": CREDENTIALS["password"] + " "}
        for _ in range(4):
            assert client.post("/api/session", json=wrong).status_code == 401
        for _ in range(31):
            assert client.post("/api/session", json=CREDENTIALS).status_code == 201
        for _ in range(5):
            assert client.post("/api/session", json=wrong).status_code == 401
        with unavailable("login_lookup"):
            response = client.post("/api/session", json=CREDENTIALS)
            assert response.status_code == 429
            assert response.json()["code"] == "rate_limited"
            assert response.json()["retryable"] is True
            assert 1 <= int(response.headers["retry-after"]) <= 900
        for i in range(21):
            assert client.post("/api/session", json={**CREDENTIALS, "login": f"name-{i}"}).status_code == 401
        assert client.post("/api/session", json={**CREDENTIALS, "login": "other"}).status_code == 429
        assert registry("SELECT count(*) FROM access.events") == [(61,)]


def test_parallel_hash_limit_and_pending_attempts(db, monkeypatch):
    slots = threading.Semaphore(0)
    release = threading.Event()
    limited = threading.Event()

    def verify(*args):
        slots.release()
        assert release.wait(5)
        return False

    monkeypatch.setattr(auth, "verify_password", verify)
    with client_for(make_app(db)) as client, ThreadPoolExecutor(6) as pool:
        def attempt():
            response = client.post("/api/session", json=CREDENTIALS)
            if response.status_code == 429:
                limited.set()
            return response

        requests = [pool.submit(attempt) for _ in range(6)]
        try:
            assert slots.acquire(timeout=3) and slots.acquire(timeout=3)
            assert limited.wait(3)
            assert not slots.acquire(timeout=0.1)
        finally:
            release.set()
        results = [r.result() for r in requests]
        assert sorted(r.status_code for r in results) == [401] * 5 + [429]
        assert next(r for r in results if r.status_code == 429).headers["retry-after"] == "1"


def test_upgrade_preserves_legacy_data_but_rejects_old_cookie(db):
    token = secrets.token_urlsafe()
    with psycopg.connect(db) as conn:
        conn.execute("CREATE TEMP TABLE users (id uuid PRIMARY KEY, source_hash text NOT NULL, access_code_id uuid)")
        conn.execute("""
            CREATE TEMP TABLE sessions (
                token_hash text PRIMARY KEY, user_id uuid, csrf_token text, expires_at timestamptz
            )
        """)
        conn.execute("INSERT INTO users VALUES (gen_random_uuid(), 'legacy', gen_random_uuid())")
        conn.execute("INSERT INTO sessions SELECT %s, id, %s, now() + interval '1 day' FROM users",
                     (auth.token_hash(token), secrets.token_hex()))
        for _ in range(2):
            conn.execute(SCHEMA.read_text(encoding="utf-8"))
        assert conn.execute("SELECT account_id FROM users").fetchall() == [(None,)]
        assert conn.execute(auth.SESSION_SQL, (auth.token_hash(token),)).fetchone() is None


@pytest.mark.parametrize("continuous", [False, True])
def test_sse_timer_checks_fresh_status_independently_of_events(db, monkeypatch, continuous):
    ids = seed_run(db)
    sql(db, "UPDATE runs SET lease_until = now() + interval '1 hour'")
    app = make_app(db)
    monkeypatch.setattr(events, "STATUS_TTL", 0.3)
    original = events.EventBus.wait
    ready = threading.Event()

    async def wait(bus, run_id, timeout):
        ready.set()
        if not continuous:
            await original(bus, run_id, 15)
        else:
            await asyncio.sleep(0.01)
            async with app.state.pool.connection() as conn:
                await conn.execute("""
                    INSERT INTO run_events (id, run_id, seq, type, payload)
                    SELECT gen_random_uuid(), %s, max(seq) + 1, 'text_delta', '{}' FROM run_events WHERE run_id = %s
                """, (run_id, run_id))

    monkeypatch.setattr(events.EventBus, "wait", wait)
    with client_for(app) as client, ThreadPoolExecutor(1) as pool:
        user = seeded_user(client, ids)
        pending = pool.submit(user.events, ids["run"])
        try:
            assert ready.wait(3)
            registry("UPDATE access.accounts SET state = 'suspended', access_version = 2, suspension_seq = 1")
            received = pending.result(timeout=2)
        finally:
            if not pending.done():
                sql(db, "UPDATE runs SET status = 'failed'")
                client.portal.call(app.state.bus.notify, ids["run"])
        assert received[0]["type"] == "accepted"
        assert (len(received) > 1) is continuous
        assert user.get(f"/api/runs/{ids['run']}/events").status_code == 401


def test_open_sse_requires_registry_even_with_cached_status(db, monkeypatch):
    ids = seed_run(db)
    sql(db, "UPDATE runs SET lease_until = now() + interval '1 hour'")
    app = make_app(db)
    monkeypatch.setattr(events, "STATUS_TTL", 0.2)
    with client_for(app) as client, ThreadPoolExecutor(1) as pool:
        user = seeded_user(client, ids)
        assert user.get("/api/me").status_code == 200
        with unavailable("account_status"):
            pending = pool.submit(user.events, ids["run"])
            try:
                assert [e["type"] for e in pending.result(timeout=2)] == ["accepted"]
            finally:
                if not pending.done():
                    sql(db, "UPDATE runs SET status = 'failed'")
        assert user.get("/api/me").status_code == 200


def test_no_more_buffered_events_after_logout(db, monkeypatch):
    original = events.format_event

    def end_session(row):
        sql(db, "DELETE FROM sessions")
        return original(row)

    with client_for(make_app(db)) as client:
        user = login(client)
        run = user.ask("Привет")
        monkeypatch.setattr(events, "format_event", end_session)
        assert [e["type"] for e in user.events(run["id"])] == ["accepted"]
