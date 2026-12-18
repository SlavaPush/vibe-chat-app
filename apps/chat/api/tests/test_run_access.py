import asyncio
import threading
import time
import uuid

import psycopg
import pytest
from conftest import (
    FakeProviders,
    change_access,
    client_for,
    login,
    make_app,
    registry,
    seed_run,
    sql,
    status_error,
    unavailable,
)

from app import auth, executor
from app.providers import TextResult, Usage


def assert_access_cancelled(db, run_id):
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline and sql(
        db, "SELECT 1 FROM runs WHERE id = %s AND status IN ('queued', 'running')", (run_id,)
    ):
        time.sleep(0.02)
    rows = sql(
        db,
        """
        SELECT r.status, r.error, e.payload->'error'
        FROM runs r JOIN run_events e ON e.run_id = r.id
        WHERE r.id = %s AND e.type = 'failed'
        """,
        (run_id,),
    )
    assert len(rows) == 1
    status, error, event_error = rows[0]
    assert status == "cancelled"
    assert error == event_error
    assert error["code"] == "run_cancelled"
    assert "доступ" in error["message"]
    assert error["retryable"] is False


@pytest.mark.parametrize("state", ["suspended", "revoked", "active"])
def test_interrupted_stream_preserves_charge_and_other_run(db, state):
    providers = FakeProviders()
    started = threading.Semaphore(0)
    interrupted = threading.Event()
    release = asyncio.Event()

    async def stream(target, system, messages, on_delta):
        providers.calls.append(("text", target.model))
        await on_delta("Часть ответа. " * 50)
        started.release()
        try:
            await release.wait()
        except asyncio.CancelledError:
            interrupted.set()
            raise
        return TextResult(Usage(200, 50), False)

    providers.stream_text = stream
    with client_for(make_app(db, providers)) as client:
        first = login(client, "maria")
        other = login(client)
        run_id = first.send(first.conversation(), "Привет").json()["id"]
        other_id = other.send(other.conversation(), "Привет").json()["id"]
        try:
            assert started.acquire(timeout=5) and started.acquire(timeout=5)
            with psycopg.connect(db) as lock:
                if state == "revoked":
                    lock.execute("SELECT id FROM runs WHERE id = %s FOR UPDATE", (run_id,))
                before = time.monotonic()
                change_access("revoked" if state == "revoked" else "suspended")
                if state == "active":
                    change_access("active", 0)
                assert interrupted.wait(10)
                elapsed = time.monotonic() - before
            print(f"{state}: прерывание через {elapsed:.3f} с")
            assert elapsed < 10
            assert_access_cancelled(db, run_id)
            assert sql(db, "SELECT status FROM runs WHERE id = %s", (other_id,)) == [("running",)]
        finally:
            client.portal.call(release.set)
        assert other.wait(other_id)["status"] == "completed"
        assert providers.count("text") == 2
        assert providers.count("text", "gpt-6-luna") == 0
        assert sql(
            db,
            """
            SELECT a.status, a.finished_at IS NOT NULL, b.state, b.reserved_tokens > 0
            FROM attempts a JOIN budget_reservations b ON b.attempt_id = a.id
            WHERE a.run_id = %s AND a.purpose = 'main'
            """,
            (run_id,),
        ) == [("unknown", True, "unknown", True)]
        if state == "active":
            current = login(client, "maria")
            assert current.get(f"/api/runs/{run_id}").json()["status"] == "cancelled"
            new = current.ask("Ещё вопрос")
            assert new["status"] == "completed"
            assert sql(db, "SELECT suspension_seq FROM runs WHERE id = %s", (new["id"],)) == [(1,)]


def test_periodic_check_cancels_queued_run_without_free_slots(db, monkeypatch):
    monkeypatch.setattr(executor, "STATUS_TTL", 0.2)
    app = make_app(db)
    with client_for(app) as client:
        app.state.executor.max_runs = 0
        user = login(client, "maria")
        run_id = user.send(user.conversation(), "Привет").json()["id"]
        assert sql(db, "SELECT status FROM runs") == [("queued",)]
        change_access("suspended")
        change_access("active", 0)
        assert_access_cancelled(db, run_id)
        assert app.state.providers.calls == []


def test_run_of_profile_without_account_is_cancelled(db):
    ids = seed_run(db, status="queued")
    other = seed_run(db, status="queued")
    sql(db, "ALTER TABLE users ALTER account_id DROP NOT NULL")
    try:
        sql(db, "UPDATE users SET account_id = NULL WHERE id = %s", (ids["user"],))
        app = make_app(db)
        with client_for(app):
            assert_access_cancelled(db, ids["run"])
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline and sql(db, "SELECT 1 FROM runs WHERE status IN ('queued', 'running')"):
                time.sleep(0.02)
            assert sql(db, "SELECT status FROM runs WHERE id = %s", (other["run"],)) == [("completed",)]
    finally:
        sql(db, "TRUNCATE users CASCADE")
        sql(db, "ALTER TABLE users ALTER account_id SET NOT NULL")


def test_locked_run_does_not_delay_other_cancellations(db, monkeypatch):
    monkeypatch.setattr(executor, "STATUS_TTL", 0.2)
    monkeypatch.setattr(auth, "ACCESS_TIMEOUT", 0.3)
    app = make_app(db)
    with client_for(app) as client:
        app.state.executor.max_runs = 0
        first = login(client, "maria")
        other = login(client)
        first_id = first.send(first.conversation(), "Привет").json()["id"]
        other_id = other.send(other.conversation(), "Привет").json()["id"]
        with psycopg.connect(db) as lock:
            lock.execute("SELECT id FROM runs WHERE id = %s FOR UPDATE", (first_id,))
            change_access("suspended")
            time.sleep(0.5)
            registry("UPDATE access.accounts SET state = 'revoked', access_version = 2, suspension_seq = 1")
            assert_access_cancelled(db, other_id)
        assert_access_cancelled(db, first_id)
        assert app.state.providers.calls == []


def test_cached_status_during_submission_does_not_restore_old_work(db):
    app = make_app(db)
    with client_for(app) as client:
        user = login(client, "maria")
        conversation_id = user.conversation()
        change_access("suspended")
        change_access("active", 0)
        response = user.send(conversation_id, "Привет")
        assert response.status_code == 202
        run_id = response.json()["id"]
        current = login(client, "maria")
        assert current.wait(run_id)["status"] == "cancelled"
        assert sql(db, "SELECT suspension_seq FROM runs") == [(0,)]
        assert_access_cancelled(db, run_id)
        assert app.state.providers.calls == []


@pytest.mark.parametrize("status", ["queued", "running"])
def test_restart_checks_suspension_before_recovery_or_claim(db, status):
    attempts = [("main", "claude-haiku-5-5", "started", None)] if status == "running" else []
    ids = seed_run(db, status=status, attempts=attempts)
    registry("UPDATE access.accounts SET state = 'suspended', access_version = 2, suspension_seq = 1")
    registry("UPDATE access.accounts SET state = 'active'")
    app = make_app(db)
    with client_for(app):
        assert_access_cancelled(db, ids["run"])
        assert sql(db, "SELECT status FROM attempts") == ([("unknown",)] if attempts else [])
        assert app.state.providers.calls == []


def test_new_request_checks_paid_flag_before_writes_but_preserves_idempotency(db):
    app = make_app(db)
    with client_for(app) as client:
        user = login(client)
        conversation_id = user.conversation()
        with unavailable("paid_operations_allowed"):
            response = user.send(conversation_id, "Привет")
            assert response.status_code == 503
            assert response.json()["code"] == "access_unavailable"
        registry("UPDATE access.settings SET paid_allowed = false")
        response = user.send(conversation_id, "Привет")
        assert response.status_code == 503
        assert response.json()["code"] == "paid_operations_stopped"
        assert response.json()["retryable"] is False
        assert response.json()["message"] == "Новые платные операции остановлены владельцем."
        for table in ("runs", "messages", "attempts", "budget_reservations"):
            assert sql(db, f"SELECT count(*) FROM {table}") == [(0,)]
        assert app.state.providers.calls == []
        registry("UPDATE access.settings SET paid_allowed = true")
        key = str(uuid.uuid4())
        run_id = user.send(conversation_id, "Привет", key=key).json()["id"]
        assert user.wait(run_id)["status"] == "completed"
        registry("UPDATE access.settings SET paid_allowed = false")
        replay = user.send(conversation_id, "Привет", key=key)
        assert replay.status_code == 200
        assert replay.json()["id"] == run_id


@pytest.mark.parametrize("kind, status", [("text", 429), ("text", 400), ("classifier", 429), ("image", 429)])
def test_paid_stop_blocks_retry_and_fallback(db, kind, status):
    providers = FakeProviders()

    def stop():
        registry("UPDATE access.settings SET paid_allowed = false")
        return status_error(status)

    providers.fail(kind, stop)
    with client_for(make_app(db, providers)) as client:
        user = login(client)
        run = user.ask("Нарисуй кота" if kind == "image" else "Привет")
        assert run["status"] == "failed"
        assert run["error"]["code"] == "paid_operations_stopped"
        assert run["error"]["retryable"] is False
        events = user.events(run["id"])
        assert events[-1]["type"] == "failed"
        assert events[-1]["payload"]["error"] == run["error"]
        assert all(event["type"] != "model_switched" for event in events)
        assert providers.count(kind) == 1
        assert sql(db, "SELECT count(*) FROM attempts WHERE status = 'started'") == [(0,)]
        assert sql(db, "SELECT count(*) FROM attempts WHERE fallback_reason IS NOT NULL") == [(0,)]


@pytest.mark.parametrize("function", ["account_status", "paid_operations_allowed"])
def test_retry_waits_for_registry_without_spending_time_or_quota(db, monkeypatch, function):
    monkeypatch.setattr(executor, "TEXT_SECONDS", 0.8)
    providers = FakeProviders()
    entered = threading.Event()
    release = asyncio.Event()
    stream = providers.stream_text

    async def refuse_once(target, system, messages, on_delta):
        if not entered.is_set():
            providers.calls.append(("text", target.model))
            entered.set()
            await release.wait()
            raise status_error(429)
        return await stream(target, system, messages, on_delta)

    providers.stream_text = refuse_once
    app = make_app(db, providers)
    with client_for(app) as client:
        user = login(client)
        run_id = user.send(user.conversation(), "Привет").json()["id"]
        assert entered.wait(5)
        with unavailable(function):
            client.portal.call(release.set)
            time.sleep(1.2)
            assert providers.count("text") == 1
            assert sql(db, "SELECT status FROM runs") == [("running",)]
            assert sql(db, "SELECT status FROM attempts WHERE purpose = 'main'") == [("refused",)]
            assert sql(db, "SELECT state FROM budget_reservations WHERE purpose = 'main'") == [("settled",)]
        assert user.wait(run_id)["status"] == "completed"
        assert providers.count("text") == 2


@pytest.mark.parametrize("change", ["suspension", "missing", "reset"])
def test_fallback_checks_fresh_status_even_with_cached_session(db, change):
    providers = FakeProviders()

    def reject():
        if change == "suspension":
            change_access("suspended")
            change_access("active", 0)
        elif change == "missing":
            registry("TRUNCATE access.events, access.accounts")
        else:
            registry("UPDATE access.accounts SET access_version = access_version + 1")
        return status_error(400)

    providers.fail("text", reject)
    with client_for(make_app(db, providers)) as client:
        user = login(client, "maria")
        run = user.ask("Привет")
        if change == "reset":
            assert run["status"] == "completed"
            assert providers.count("text", "gpt-6-luna") == 1
        else:
            assert_access_cancelled(db, run["id"])
            assert providers.count("text") == 1
            assert run["switch_reason"] is None


def test_unavailable_registry_at_restart_leaves_run_for_recovery(db):
    ids = seed_run(db)
    app = make_app(db)
    with unavailable("account_status"), client_for(app):
        assert sql(db, "SELECT status FROM runs") == [("running",)]
        assert app.state.providers.calls == []
    registry("UPDATE access.accounts SET suspension_seq = 1, access_version = 2")
    with client_for(app):
        assert_access_cancelled(db, ids["run"])
        assert app.state.providers.calls == []


def test_paid_stop_does_not_interrupt_current_call(db):
    providers = FakeProviders()

    def stop():
        registry("UPDATE access.settings SET paid_allowed = false")

    providers.fail("text", stop)
    with client_for(make_app(db, providers)) as client:
        assert login(client).ask("Привет")["status"] == "completed"
        assert providers.count("text") == 1
