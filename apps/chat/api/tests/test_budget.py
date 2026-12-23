import json
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from conftest import FakeProviders, client_for, create_test_account, login, make_app, sql, status_error

from app import budget
from app.config import Limits
from app.policy import CLASSIFIER_PROMPT, classifier_input
from app.routing import CLASSIFIER_OUTPUT_TOKENS


def classifier_reservation(text: str) -> int:
    data = classifier_input(text, [])
    return budget.input_token_bound(CLASSIFIER_PROMPT, [{"role": "user", "content": data}]) + CLASSIFIER_OUTPUT_TOKENS


def charged(db) -> int:
    return sql(
        db,
        """
        SELECT coalesce(sum(CASE WHEN state = 'settled' THEN input_tokens + output_tokens ELSE reserved_tokens END), 0)
        FROM budget_reservations
        """,
    )[0][0]


def test_input_bound_covers_every_utf8_byte():
    for text in ("привет мир " * 300, "🙂" * 1000, "汉字" * 500):
        messages = [{"role": "user", "content": text}]
        assert budget.input_token_bound("Системный промпт", messages) >= len(text.encode("utf-8"))
    payload = json.dumps({"system": "", "messages": []})
    assert budget.input_token_bound("", []) >= len(payload)


def test_run_quota_is_checked_at_creation(db):
    with client_for(make_app(db, user_limits=Limits(1, 5, 10_000_000))) as client:
        user = login(client)
        user.ask("Привет")
        assert_quota(user.send(user.conversation(), "Ещё"))


def assert_quota(response):
    assert response.status_code == 429
    assert response.json()["code"] == "quota_exceeded"
    assert response.json()["retryable"] is False


def test_no_messages_allowed(db):
    providers = FakeProviders()
    _, username, _ = create_test_account()
    with client_for(make_app(db, providers)) as client:
        user = login(client, username)
        conversation = user.conversation()
        assert_quota(user.send(conversation, "Привет"))
        assert_quota(user.send(conversation, "Кот", model="image"))
    assert providers.calls == []
    for table in ("runs", "messages", "budget_reservations"):
        assert sql(db, f"SELECT count(*) FROM {table}") == [(0,)]


def test_test_account_quota_and_idempotency_across_logins(db):
    providers = FakeProviders()
    _, username, _ = create_test_account(1)
    with client_for(make_app(db, providers)) as client:
        user = login(client, username)
        conversation = user.conversation()
        assert_quota(user.send(conversation, "Кот", model="image"))
        assert providers.calls == []
        assert sql(db, "SELECT count(*) FROM runs") == [(0,)]
        assert sql(db, "SELECT count(*) FROM budget_reservations") == [(0,)]
        key = str(uuid.uuid4())
        text = "Как нарисовать кота карандашом?"
        first = user.send(conversation, text, key=key)
        assert first.status_code == 202
        assert user.wait(first.json()["id"])["status"] == "completed"
        calls = providers.calls.copy()
        second = login(client, username)
        assert second.id == user.id
        replay = second.send(conversation, text, key=key)
        assert replay.status_code == 200
        assert replay.json()["id"] == first.json()["id"]
        assert second.send(conversation, "Другое", key=key).status_code == 409
        assert_quota(second.send(second.conversation(), "Ещё одно сообщение"))
        assert_quota(second.send(conversation, "Кот", model="image"))
        assert providers.calls == calls
        assert providers.count("text") == 1
        assert providers.count("image") == 0


@pytest.mark.parametrize("image", [False, True])
def test_parallel_test_sessions_accept_one_text_only(db, image):
    providers = FakeProviders()
    _, username, _ = create_test_account(1)
    with client_for(make_app(db, providers)) as client, ThreadPoolExecutor(2) as pool:
        users = [login(client, username) for _ in range(2)]
        conversations = [user.conversation() for user in users]
        requests = [
            pool.submit(users[0].send, conversations[0], "Привет"),
            pool.submit(users[1].send, conversations[1], "Кот", "image" if image else "auto"),
        ]
        accepted, denied = sorted((future.result() for future in requests), key=lambda r: r.status_code)
        assert accepted.status_code == 202
        assert_quota(denied)
        assert users[0].wait(accepted.json()["id"])["status"] == "completed"
    assert sql(db, "SELECT count(*) FROM runs") == [(1,)]
    assert sql(db, "SELECT sum(runs) FROM budget_reservations") == [(1,)]
    assert providers.count("moderation") == providers.count("classifier") == providers.count("text") == 1
    assert providers.count("image") == 0


@pytest.mark.parametrize("model", ["auto", "gpt-6.1-terra"])
def test_classifier_image_consumes_test_message_without_generation(db, model):
    providers = FakeProviders()
    _, username, _ = create_test_account(1)
    with client_for(make_app(db, providers)) as client:
        user = login(client, username)
        run = user.ask("Нарисуй кота", model=model)
        assert run["intent"] == "image"
        assert run["status"] == "failed"
        assert run["error"]["code"] == "quota_exceeded"
        events = user.events(run["id"])
        assert [event["type"] for event in events] == ["accepted", "checks_passed", "failed"]
        assert events[-1]["payload"]["error"] == run["error"]
        assert_quota(user.send(user.conversation(), "Ещё"))
    assert providers.count("moderation") == providers.count("classifier") == 1
    assert providers.count("image") == providers.count("text") == 0
    assert sql(db, "SELECT sum(runs), sum(images) FROM budget_reservations") == [(1, 0)]
    assert sql(db, "SELECT count(*) FROM assets") == [(0,)]


def test_source_limit_survives_new_session_and_restart(db):
    settings = dict(source_limits=Limits(2, 25, 50_000_000))
    with client_for(make_app(db, **settings)) as client:
        first = login(client)
        first.ask("Привет")
        first.ask("Привет")
        second = login(client)
        assert second.send(second.conversation(), "Привет").status_code == 429
    with client_for(make_app(db, **settings)) as client:
        third = login(client)
        response = third.send(third.conversation(), "Привет")
        assert response.status_code == 429
        assert response.json()["code"] == "quota_exceeded"


def test_dense_input_exhausts_tokens_before_classifier(db):
    text = "🙂" * 2000
    limit = classifier_reservation(text) - 1
    providers = FakeProviders()
    with client_for(make_app(db, providers, user_limits=Limits(60, 5, limit))) as client:
        user = login(client)
        run = user.ask(text)
        assert run["status"] == "failed"
        assert run["error"]["code"] == "quota_exceeded"
        assert providers.count("classifier") == 0
        assert providers.count("text") == 0
    assert charged(db) <= limit


def test_token_exhaustion_before_fallback_does_not_call_reserve_provider(db):
    providers = FakeProviders()

    def consume_budget():
        user_id = sql(db, "SELECT id FROM users")[0][0]
        run_id = sql(db, "SELECT id FROM runs")[0][0]
        sql(
            db,
            """
            INSERT INTO budget_reservations (id, run_id, user_id, source_hash, purpose, reserved_tokens, state)
            VALUES (%s, %s, %s, 'other', 'main', 999000, 'reserved')
            """,
            (str(uuid.uuid4()), run_id, user_id),
        )
        return status_error(400)

    providers.fail("text:claude-haiku-5-5", consume_budget)
    with client_for(make_app(db, providers)) as client:
        user = login(client)
        run = user.ask("Привет")
        assert run["status"] == "failed"
        assert run["error"]["code"] == "quota_exceeded"
        assert providers.count("text", "claude-haiku-5-5") == 1
        assert providers.count("text", "gpt-6-luna") == 0


def test_parallel_requests_do_not_exceed_source_limits(db):
    text = "Привет"
    limit = classifier_reservation(text) * 2 + 100
    providers = FakeProviders()
    with client_for(make_app(db, providers, source_limits=Limits(3, 25, limit))) as client:
        users = [login(client) for _ in range(6)]
        conversations = [user.conversation() for user in users]
        with ThreadPoolExecutor(max_workers=6) as pool:
            responses = list(pool.map(lambda pair: pair[0].send(pair[1], text), zip(users, conversations)))
        accepted = [response for response in responses if response.status_code == 202]
        assert len(accepted) == 3
        assert {response.json()["code"] for response in responses if response.status_code != 202} == {"quota_exceeded"}
        for user, response in zip(users, responses):
            if response.status_code == 202:
                user.wait(response.json()["id"])
    assert sql(db, "SELECT count(*) FROM budget_reservations WHERE purpose = 'run'") == [(3,)]
    assert charged(db) <= limit


def test_participant_quota_follows_profile_across_sessions_and_restart(db):
    settings = dict(user_limits=Limits(1, 5, 10_000_000))
    with client_for(make_app(db, **settings)) as client:
        login(client, "maria").ask("Привет")
        second = login(client, "maria")
        response = second.send(second.conversation(), "Привет")
        assert response.status_code == 429
        assert response.json()["code"] == "quota_exceeded"
    with client_for(make_app(db, **settings)) as client:
        third = login(client, "maria")
        assert third.send(third.conversation(), "Привет").status_code == 429
        other = login(client)
        assert other.send(other.conversation(), "Привет").status_code == 202


def test_parallel_sessions_of_one_profile_do_not_exceed_participant_limit(db):
    with client_for(make_app(db, user_limits=Limits(1, 5, 10_000_000))) as client:
        users = [login(client, "maria") for _ in range(6)]
        conversations = [user.conversation() for user in users]
        with ThreadPoolExecutor(max_workers=6) as pool:
            responses = list(pool.map(lambda pair: pair[0].send(pair[1], "Привет"), zip(users, conversations)))
        accepted = [response for response in responses if response.status_code == 202]
        assert len(accepted) == 1
        assert {response.json()["code"] for response in responses if response.status_code != 202} <= {"quota_exceeded", "rate_limited"}
        for user, response in zip(users, responses):
            if response.status_code == 202:
                user.wait(response.json()["id"])


def test_executor_images_and_tokens_count_toward_profile(db):
    with client_for(make_app(db, user_limits=Limits(60, 1, 10_000_000))) as client:
        assert login(client, "maria").ask("Нарисуй кота")["status"] == "completed"
        run = login(client, "maria").ask("Нарисуй собаку")
        assert run["status"] == "failed"
        assert run["error"]["code"] == "quota_exceeded"

    used = sql(
        db,
        "SELECT sum(CASE WHEN state = 'settled' THEN input_tokens + output_tokens ELSE reserved_tokens END) FROM budget_reservations",
    )[0][0]
    providers = FakeProviders()
    with client_for(make_app(db, providers, user_limits=Limits(60, 5, used + 10))) as client:
        run = login(client, "maria").ask("Привет")
        assert run["status"] == "failed"
        assert run["error"]["code"] == "quota_exceeded"
        assert providers.count("classifier") == 0
