"""Rate limits: sign-in (threat model T8) and model calls (T11).

Sign-in: in memory, per email and per client IP: after MAX_FAILURES failed sign-ins
within WINDOW_SECONDS, further attempts are refused until the window passes.
This is enough for one backend process (our deployment); several processes
would need a shared store.
"""

import time
from collections import defaultdict, deque
from threading import Lock

from fastapi import HTTPException, status

MAX_FAILURES = 5
WINDOW_SECONDS = 15 * 60


class LoginRateLimiter:
    def __init__(self, max_failures: int = MAX_FAILURES, window: float = WINDOW_SECONDS,
                 clock=time.monotonic) -> None:
        self.max_failures = max_failures
        self.window = window
        self._clock = clock
        self._failures: dict[str, deque[float]] = defaultdict(deque)
        self._lock = Lock()

    def _recent(self, key: str) -> deque[float]:
        q = self._failures[key]
        cutoff = self._clock() - self.window
        while q and q[0] < cutoff:
            q.popleft()
        return q

    def blocked(self, *keys: str) -> bool:
        with self._lock:
            return any(len(self._recent(k)) >= self.max_failures for k in keys)

    def record_failure(self, *keys: str) -> None:
        with self._lock:
            now = self._clock()
            for k in keys:
                self._recent(k).append(now)

    def reset(self, *keys: str) -> None:
        with self._lock:
            for k in keys:
                self._failures.pop(k, None)


login_limiter = LoginRateLimiter()


# --- Model calls (threat model T11, cost abuse) ------------------------------
#
# Every endpoint that calls the model spends from one budget per user, so a
# student cannot run up the bill by hopping between features. Costlier calls
# spend more units. The budget is spent before the call, so a call that fails
# (and its retry) still counts: otherwise a failing request could be repeated
# for free. In memory, like the sign-in limit: fine for one backend process.

MODEL_UNITS_PER_WINDOW = 30
MODEL_WINDOW_SECONDS = 10 * 60
# Units per call. Map building and contradiction checks read a whole course
# (up to 90 s per attempt); compare and quizzes read one topic.
COST_MAP = 3
COST_CONTRADICTION_CHECK = 3
COST_COMPARE = 1
COST_QUIZ = 1
COST_EXAM_GENERATION = 1
COST_EXAM_GRADING = 1
COST_OCR = 1  # per batch of scanned pages read from an upload (uploads/ocr.py)


class ModelQuota:
    def __init__(self, units: int = MODEL_UNITS_PER_WINDOW,
                 window: float = MODEL_WINDOW_SECONDS, clock=time.monotonic) -> None:
        self.units = units
        self.window = window
        self._clock = clock
        self._spent: dict[int, deque[tuple[float, int]]] = defaultdict(deque)  # (time, cost)
        self._lock = Lock()

    def _recent(self, user_id: int, now: float) -> deque[tuple[float, int]]:
        q = self._spent[user_id]
        while q and q[0][0] <= now - self.window:
            q.popleft()
        return q

    def try_spend(self, user_id: int, cost: int) -> float | None:
        """Spend `cost` units for this user. Returns None if they were spent,
        or the seconds until enough units come back if not (nothing spent)."""
        with self._lock:
            now = self._clock()
            q = self._recent(user_id, now)
            used = sum(c for _, c in q)
            if used + cost <= self.units:
                q.append((now, cost))
                return None
            # Walk the oldest spends until enough would have expired.
            freed = 0
            for spent_at, c in q:
                freed += c
                if used - freed + cost <= self.units:
                    return max(1.0, spent_at + self.window - now)
            return self.window  # cost is larger than the whole budget

    def refund(self, user_id: int, cost: int) -> None:
        """Give back the user's latest spend of `cost`: for a request refused
        before any model call (for example input over the size cap)."""
        with self._lock:
            q = self._spent.get(user_id)
            if not q:
                return
            for i in range(len(q) - 1, -1, -1):
                if q[i][1] == cost:
                    del q[i]
                    return

    def reset(self) -> None:
        with self._lock:
            self._spent.clear()


model_quota = ModelQuota()


def spend_model_quota(user_id: int, cost: int) -> None:
    """Call right before a model call. Raises 429 when the user's budget is
    used up, with Retry-After in seconds."""
    wait = model_quota.try_spend(user_id, cost)
    if wait is not None:
        minutes = max(1, round(wait / 60))
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "The duck has done a lot of AI work for you in a short time. "
            f"Take a break and try again in about {minutes} minute"
            f"{'s' if minutes != 1 else ''}.",
            headers={"Retry-After": str(int(wait) + 1)},
        )
