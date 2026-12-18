import asyncio
import hashlib
import hmac
import ipaddress
import logging
import secrets
import time
from contextlib import suppress
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from functools import wraps

import psycopg
from fastapi import APIRouter, Depends, Request, Response

from app.db import fetch_one
from app.errors import AppError
from app.passwords import hash_password, normalize_login, verify_password
from app.schemas import LogoutResponse, Session, SessionRequest

SESSION_DAYS = 7
STATUS_TTL = 5
ACCESS_TIMEOUT = 2
PASSWORD_WAIT = 5
DUMMY_HASH = hash_password(secrets.token_urlsafe(32))
FORWARDED_HEADERS = ("x-forwarded-for", "x-real-ip", "true-client-ip", "cf-connecting-ip", "forwarded")

SESSION_SQL = """
SELECT s.user_id, s.account_id, s.access_version, s.suspension_seq, s.csrf_token, s.expires_at
FROM sessions s JOIN users u ON u.id = s.user_id AND u.account_id = s.account_id
WHERE s.token_hash = %s AND s.expires_at > now()
"""

log = logging.getLogger("uvicorn.error")

router = APIRouter()


@dataclass(frozen=True)
class CurrentUser:
    user_id: str
    csrf_token: str
    expires_at: datetime
    source_hash: str
    suspension_seq: int
    messages_allowed: int | None


def forwarded_chain(request: Request) -> list[str]:
    return [item.strip() for value in request.headers.getlist("x-forwarded-for") for item in value.split(",")]


def client_ip(request: Request) -> str:
    settings = request.app.state.settings
    peer = request.client.host if request.client else "unknown"
    if not settings.trust_proxy_headers:
        return peer
    source = settings.client_ip_source
    chain = forwarded_chain(request)
    if source == "xff_from_end":
        candidate = chain[-settings.proxy_hops] if len(chain) >= settings.proxy_hops else ""
    elif source == "xff_first":
        candidate = chain[0] if chain else ""
    else:
        candidate = request.headers.get(source, "").strip()
    try:
        ipaddress.ip_address(candidate)
    except ValueError:
        return peer
    return candidate


def keyed_hash(request: Request, value: str) -> str:
    salt = request.app.state.settings.quota_salt.encode()
    return hmac.new(salt, value.encode(), hashlib.sha256).hexdigest()


def source_hash(request: Request) -> str:
    return keyed_hash(request, client_ip(request))


def log_forwarded_chain(request: Request, source: str) -> None:
    chain = forwarded_chain(request)
    present = [name for name in FORWARDED_HEADERS if name in request.headers]
    singles = {name: keyed_hash(request, request.headers[name])[:8] for name in present if name != "x-forwarded-for"}
    log.info(
        "forwarded chain: count=%d xff=%s headers=%s values=%s source=%s",
        len(chain),
        [keyed_hash(request, item)[:8] for item in chain],
        present,
        singles,
        source[:8],
    )


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def cookie_name(request: Request) -> str:
    return "__Host-vc_session" if request.app.state.settings.cookie_secure else "vc_session"


def check_origin(request: Request) -> None:
    origins = request.headers.getlist("origin")
    if len(origins) != 1 or origins[0] not in request.app.state.settings.allowed_origins:
        raise AppError("csrf_failed")


def access_operation(operation):
    @wraps(operation)
    async def timed(*args, **kwargs):
        task = asyncio.create_task(operation(*args, **kwargs))
        try:
            return await asyncio.wait_for(asyncio.shield(task), timeout=ACCESS_TIMEOUT)
        except (psycopg.Error, OSError):
            raise AppError("access_unavailable") from None
        finally:
            if not task.done():
                task.cancel()
                task.add_done_callback(lambda t: None if t.cancelled() else t.exception())

    return timed


@access_operation
async def access_row(pool, query: str, params: tuple) -> dict | None:
    async with pool.connection() as conn:
        return await fetch_one(conn, query, params)


async def require_paid_operations(conn) -> None:
    row = await fetch_one(conn, "SELECT access.paid_operations_allowed() AS allowed")
    if row["allowed"] is None:
        raise AppError("access_unavailable")
    if not row["allowed"]:
        raise AppError("paid_operations_stopped")


def cache_active_status(cache: dict, status: dict, started: float) -> None:
    if status["is_test"]:
        return
    account_id = status["account_id"]
    current = cache.get(account_id)
    if current and current[0] > started:
        return
    entry = (started, status["access_version"], status["suspension_seq"])
    cache[account_id] = entry

    def expire():
        if cache.get(account_id) is entry:
            del cache[account_id]

    asyncio.get_running_loop().call_later(STATUS_TTL - (time.monotonic() - started), expire)


@access_operation
async def active_session(request: Request, *, fresh: bool = False) -> dict:
    token = request.cookies.get(cookie_name(request))
    if not token:
        raise AppError("unauthorized")
    state = request.app.state
    async with state.pool.connection() as conn:
        row = await fetch_one(conn, SESSION_SQL, (token_hash(token),))
        if row is None:
            raise AppError("unauthorized")
        account_id = row["account_id"]
        cached = state.access_cache.get(account_id)
        now = time.monotonic()
        if not fresh and cached and now - cached[0] < STATUS_TTL and cached[1] == row["access_version"]:
            row["suspension_seq"] = cached[2]
            row["messages_allowed"] = None
            return row
        status = await fetch_one(conn, "SELECT * FROM access.account_status(%s)", (account_id,))
    if not status or status["state"] != "active":
        state.access_cache.pop(account_id, None)
        raise AppError("unauthorized")
    cache_active_status(state.access_cache, status, now)
    if status["access_version"] != row["access_version"]:
        raise AppError("unauthorized")
    row["suspension_seq"] = status["suspension_seq"]
    row["messages_allowed"] = status["messages_allowed"]
    return row


async def current_user(request: Request) -> CurrentUser:
    row = await active_session(request)
    return CurrentUser(
        str(row["user_id"]), row["csrf_token"], row["expires_at"], source_hash(request),
        row["suspension_seq"], row["messages_allowed"],
    )


async def mutating_user(request: Request, user: CurrentUser = Depends(current_user)) -> CurrentUser:
    check_origin(request)
    header = request.headers.get("x-csrf-token", "")
    if not hmac.compare_digest(header.encode(), user.csrf_token.encode()):
        raise AppError("csrf_failed")
    return user


async def authenticate(state, body: SessionRequest) -> tuple[float, dict]:
    account = await access_row(state.pool, "SELECT * FROM access.login_lookup(%s)", (normalize_login(body.login),))
    stored = account["password_hash"] if account else DUMMY_HASH
    try:
        await asyncio.wait_for(state.password_slots.acquire(), timeout=PASSWORD_WAIT)
    except TimeoutError:
        raise AppError("access_unavailable") from None
    check = asyncio.create_task(asyncio.to_thread(verify_password, body.password, stored))
    check.add_done_callback(lambda _: state.password_slots.release())
    valid = await asyncio.shield(check)
    args = (account["account_id"], account["access_version"], valid) if account else (None, None, False)
    started = time.monotonic()
    status = await access_row(state.pool, "SELECT * FROM access.login_finish(%s, %s, %s)", args)
    if status is None:
        raise AppError("invalid_credentials")
    return started, status


@access_operation
async def save_session(request: Request, status: dict, source: str, token: str, csrf: str, expires: datetime) -> str:
    account_id = status["account_id"]
    async with request.app.state.pool.connection() as conn:
        if previous := request.cookies.get(cookie_name(request)):
            await conn.execute("DELETE FROM sessions WHERE token_hash = %s", (token_hash(previous),))
        profile = await fetch_one(
            conn,
            """
            INSERT INTO users (id, account_id, source_hash) VALUES (gen_random_uuid(), %s, %s)
            ON CONFLICT (account_id) DO UPDATE SET source_hash = excluded.source_hash
            RETURNING id
            """,
            (account_id, source),
        )
        await conn.execute(
            """
            INSERT INTO sessions (token_hash, user_id, account_id, access_version, suspension_seq, csrf_token, expires_at)
            VALUES (%s, %s, %s, %s, %s, %s, %s)
            """,
            (token_hash(token), profile["id"], account_id, status["access_version"], status["suspension_seq"], csrf, expires),
        )
    return str(profile["id"])


@router.post("/api/session", status_code=201, dependencies=[Depends(check_origin)])
async def create_session(body: SessionRequest, request: Request, response: Response) -> Session:
    state = request.app.state
    source = source_hash(request)
    if state.settings.log_forwarded_chain:
        log_forwarded_chain(request, source)
    pair = keyed_hash(request, source + body.login.strip().lower())
    with state.session_limiter.attempt(source, pair):
        started, status = await authenticate(state, body)
        token = secrets.token_urlsafe(32)
        csrf = secrets.token_hex(16)
        now = datetime.now(timezone.utc)
        expires = now + timedelta(days=SESSION_DAYS)
        if status["expires_at"] is not None:
            expires = min(expires, status["expires_at"])
        user_id = await save_session(request, status, source, token, csrf, expires)
        cache_active_status(state.access_cache, status, started)
    response.set_cookie(
        cookie_name(request),
        token,
        max_age=int((expires - now).total_seconds()),
        httponly=True,
        secure=state.settings.cookie_secure,
        samesite="lax",
        path="/",
    )
    return Session(user_id=user_id, expires_at=expires, csrf_token=csrf)


@router.get("/api/me")
async def me(user: CurrentUser = Depends(current_user)) -> Session:
    return Session(user_id=user.user_id, expires_at=user.expires_at, csrf_token=user.csrf_token)


@router.post("/api/logout")
@router.post("/api/auth/logout", include_in_schema=False)
@router.post("/auth/logout", include_in_schema=False)
async def logout(request: Request, response: Response, user: CurrentUser = Depends(mutating_user)) -> LogoutResponse:
    name = cookie_name(request)
    pool = request.app.state.pool
    deleted = await access_row(
        pool, "DELETE FROM sessions WHERE token_hash = %s RETURNING account_id", (token_hash(request.cookies[name]),)
    )
    if deleted is None:
        raise AppError("unauthorized")
    with suppress(AppError):
        await access_row(pool, "SELECT access.record_logout(%s)", (deleted["account_id"],))
    response.delete_cookie(
        name,
        path="/",
        httponly=True,
        secure=request.app.state.settings.cookie_secure,
        samesite="lax",
    )
    return LogoutResponse()
