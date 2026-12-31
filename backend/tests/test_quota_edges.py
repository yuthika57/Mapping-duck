"""More cases for the per-user model budget (threat model T11) and its 429
message, plus the validation handler that keeps 422s from echoing input."""

import pytest
from fastapi import HTTPException

from app.auth import ratelimit
from app.auth.ratelimit import (
    COST_COMPARE,
    COST_CONTRADICTION_CHECK,
    COST_EXAM_GENERATION,
    COST_EXAM_GRADING,
    COST_MAP,
    COST_OCR,
    COST_QUIZ,
    MODEL_UNITS_PER_WINDOW,
    ModelQuota,
    spend_model_quota,
)


class FakeClock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


@pytest.fixture
def clock():
    return FakeClock()


# --- ModelQuota ---------------------------------------------------------------------


def test_exactly_the_whole_budget_can_be_spent(clock):
    quota = ModelQuota(units=10, window=600, clock=clock)
    for _ in range(10):
        assert quota.try_spend(1, 1) is None
    assert quota.try_spend(1, 1) is not None


def test_a_cost_larger_than_the_whole_budget_waits_a_full_window(clock):
    quota = ModelQuota(units=5, window=600, clock=clock)
    assert quota.try_spend(1, 6) == 600
    # ...and nothing was spent.
    assert quota.try_spend(1, 5) is None


def test_a_spend_expires_exactly_at_the_window_edge(clock):
    quota = ModelQuota(units=1, window=600, clock=clock)
    assert quota.try_spend(1, 1) is None
    clock.now += 599.9
    assert quota.try_spend(1, 1) is not None
    clock.now += 0.1  # now exactly 600 s after the spend
    assert quota.try_spend(1, 1) is None


def test_wait_is_never_shorter_than_one_second(clock):
    quota = ModelQuota(units=1, window=600, clock=clock)
    quota.try_spend(1, 1)
    clock.now += 599.95
    assert quota.try_spend(1, 1) == 1.0


def test_wait_counts_from_the_spend_that_frees_enough(clock):
    quota = ModelQuota(units=6, window=600, clock=clock)
    quota.try_spend(1, 1)  # t=1000
    clock.now += 100
    quota.try_spend(1, 1)  # t=1100
    clock.now += 100
    quota.try_spend(1, 4)  # t=1200, 6 of 6 used
    # Needs 2 units: the first two spends must expire, the second at t=1700.
    assert quota.try_spend(1, 2) == 1700 - 1200


def test_refund_only_removes_a_spend_of_that_cost(clock):
    quota = ModelQuota(units=4, window=600, clock=clock)
    quota.try_spend(1, 3)
    quota.refund(1, 1)  # no spend of 1: nothing changes
    assert quota.try_spend(1, 2) is not None
    quota.refund(1, 3)
    assert quota.try_spend(1, 2) is None


def test_refund_takes_back_the_newest_of_equal_spends(clock):
    quota = ModelQuota(units=2, window=600, clock=clock)
    quota.try_spend(1, 1)  # t=1000
    clock.now += 500
    quota.try_spend(1, 1)  # t=1500
    quota.refund(1, 1)  # removes the t=1500 spend
    clock.now += 100  # t=1600: the t=1000 spend has expired
    assert quota.try_spend(1, 2) is None


def test_refund_for_an_unknown_user_is_harmless(clock):
    quota = ModelQuota(units=2, window=600, clock=clock)
    quota.refund(99, 1)
    assert quota.try_spend(99, 2) is None


def test_reset_clears_every_user(clock):
    quota = ModelQuota(units=1, window=600, clock=clock)
    quota.try_spend(1, 1)
    quota.try_spend(2, 1)
    quota.reset()
    assert quota.try_spend(1, 1) is None and quota.try_spend(2, 1) is None


def test_old_spends_are_forgotten_as_time_passes(clock):
    quota = ModelQuota(units=3, window=60, clock=clock)
    for _ in range(50):
        assert quota.try_spend(1, 3) is None
        clock.now += 61
    assert len(quota._spent[1]) == 1


# --- Costs --------------------------------------------------------------------------------


def test_costlier_calls_cost_more_and_every_cost_fits_the_budget():
    assert COST_MAP > COST_COMPARE and COST_CONTRADICTION_CHECK > COST_QUIZ
    for cost in (COST_MAP, COST_CONTRADICTION_CHECK, COST_COMPARE, COST_QUIZ,
                 COST_EXAM_GENERATION, COST_EXAM_GRADING, COST_OCR):
        assert 1 <= cost <= MODEL_UNITS_PER_WINDOW


# --- spend_model_quota's 429 -------------------------------------------------------------


@pytest.fixture
def shared(monkeypatch, clock):
    quota = ModelQuota(units=2, window=600, clock=clock)
    monkeypatch.setattr(ratelimit, "model_quota", quota)
    return quota


def test_spend_passes_while_budget_is_left(shared):
    spend_model_quota(1, 1)
    spend_model_quota(1, 1)


def test_429_says_how_many_minutes_and_sets_retry_after(shared, clock):
    spend_model_quota(1, 2)
    clock.now += 60
    with pytest.raises(HTTPException) as err:
        spend_model_quota(1, 1)
    assert err.value.status_code == 429
    assert "about 9 minutes" in err.value.detail
    assert err.value.headers == {"Retry-After": str(540 + 1)}


def test_429_uses_singular_minute_for_a_short_wait(shared, clock):
    spend_model_quota(1, 2)
    clock.now += 590
    with pytest.raises(HTTPException) as err:
        spend_model_quota(1, 1)
    assert "about 1 minute." in err.value.detail


# --- The 422 handler -----------------------------------------------------------------------


def test_422_lists_where_and_why_but_not_the_value(client):
    secret = "my-very-secret-value-" * 10
    r = client.post("/api/auth/login", json={"email": "ana@example.edu", "password": secret})
    assert r.status_code == 422
    assert secret[:20] not in r.text
    [error] = r.json()["detail"]
    assert set(error) == {"loc", "msg", "type"}
    assert error["loc"] == ["body", "password"]


def test_422_for_a_missing_field(client):
    r = client.post("/api/auth/login", json={"email": "ana@example.edu"})
    assert r.status_code == 422
    assert r.json()["detail"][0]["loc"] == ["body", "password"]
    assert r.json()["detail"][0]["type"] == "missing"


def test_422_for_a_body_that_is_not_json(client):
    r = client.post("/api/auth/login", content=b"email=a&password=b",
                    headers={"content-type": "application/json"})
    assert r.status_code == 422
    assert "password=b" not in r.text


def test_422_for_a_bad_query_parameter_does_not_echo_it(client):
    client.post("/api/auth/register",
                json={"email": "ana@example.edu", "password": "correct horse battery"})
    course = client.post("/api/courses", json={"name": "OS"}).json()["id"]
    r = client.get(f"/api/courses/{course}/search", params={"q": "x", "k": "lots<b>"})
    assert r.status_code == 422 and "lots<b>" not in r.text


def test_unknown_route_is_404(client):
    assert client.get("/api/no-such-thing").status_code == 404


def test_wrong_method_is_405(client):
    assert client.delete("/api/auth/me").status_code == 405
