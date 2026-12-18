import math
import time
from collections import deque
from contextlib import contextmanager
from dataclasses import dataclass, field
from threading import Lock

from app.errors import AppError

WINDOW = 15 * 60


@dataclass
class Counter:
    failures: deque[float] = field(default_factory=deque)
    pending: int = 0

    def check(self, now: float, limit: int) -> None:
        while self.failures and self.failures[0] <= now - WINDOW:
            self.failures.popleft()
        if len(self.failures) + self.pending >= limit:
            retry = math.ceil(self.failures[0] + WINDOW - now) if self.failures else 1
            raise AppError("rate_limited", "Слишком много попыток входа. Повторите позже.", retry_after=max(1, retry))


class SessionRateLimiter:
    def __init__(self) -> None:
        self.lock = Lock()
        self.counters: dict[str, Counter] = {}
        self.cleanup_at = time.monotonic() + WINDOW

    @contextmanager
    def attempt(self, source_key: str, pair_key: str):
        with self.lock:
            now = time.monotonic()
            if now >= self.cleanup_at:
                self.counters = {
                    key: c for key, c in self.counters.items()
                    if c.pending or (c.failures and c.failures[-1] > now - WINDOW)
                }
                self.cleanup_at = now + WINDOW
            source = self.counters.setdefault(source_key, Counter())
            source.check(now, 30)
            pair = self.counters.setdefault(pair_key, Counter())
            pair.check(now, 5)
            source.pending += 1
            pair.pending += 1

        outcome = None
        try:
            yield
            outcome = "ok"
        except AppError as exc:
            outcome = exc.code
            raise
        finally:
            with self.lock:
                source.pending -= 1
                pair.pending -= 1
                if outcome == "invalid_credentials":
                    now = time.monotonic()
                    source.failures.append(now)
                    pair.failures.append(now)
                elif outcome == "ok":
                    pair.failures.clear()
                for key, counter in ((source_key, source), (pair_key, pair)):
                    if not counter.pending and not counter.failures:
                        del self.counters[key]
