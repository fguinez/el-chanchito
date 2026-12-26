"""The service's startup run skips BanChile while its data is fresh.

No database, browser or bank: the DB writer seam is patched out and the
scrapers are stubs that count their runs. Every value is synthetic.
"""

import asyncio
from datetime import UTC, datetime, timedelta
from unittest.mock import MagicMock

import pytest

import main
from db.writer import TransactionWriteResult
from scrapers import session_account
from scrapers.backends import banchile_web
from scrapers.base import BaseScraper, ProductScrapeResult

RUT = "00.000.000-0"
OTHER_RUT = "11.111.111-1"


class _Scraper(BaseScraper):
    method = "web"
    institution = "banchile"

    def __init__(self, institution="banchile"):
        self.institution = institution
        self.rut = RUT
        self.runs = 0

    async def scrape_transactions(self):
        self.runs += 1
        return []

    async def scrape_products(self):
        return ProductScrapeResult([], [])


@pytest.fixture(autouse=True)
def writer(monkeypatch):
    """The patched DB seam; `last` is what `last_run_outcome` returns."""
    monkeypatch.delenv("BANCHILE_STARTUP_MIN_AGE_HOURS", raising=False)
    mocks = MagicMock()
    mocks.start.return_value = "run-1"
    mocks.last.return_value = None
    monkeypatch.setattr(main, "start_scraper_run", mocks.start)
    monkeypatch.setattr(main, "finish_scraper_run", mocks.finish)
    monkeypatch.setattr(main, "last_run_outcome", mocks.last)
    monkeypatch.setattr(main, "write_transactions", lambda rows: TransactionWriteResult())
    return mocks


def _success(hours_ago, status="success"):
    return status, datetime.now(UTC) - timedelta(hours=hours_ago)


def _start(scraper, slug="banchile"):
    asyncio.run(main.run_all_once({slug: scraper}, startup=True))


def test_a_fresh_success_records_a_skipped_run(writer):
    """The bank is not contacted, and the run row says why."""
    writer.last.return_value = _success(3)
    scraper = _Scraper()

    _start(scraper)

    assert scraper.runs == 0
    writer.last.assert_called_once_with("web", "banchile")
    writer.start.assert_called_once_with("web", "banchile")
    writer.finish.assert_called_once_with(
        "run-1",
        "skipped",
        error_message=(
            "startup run skipped: the last successful run is 3.0 h old "
            "(BANCHILE_STARTUP_MIN_AGE_HOURS=12)"
        ),
    )


@pytest.mark.parametrize(
    ("raw", "hours", "runs"),
    [
        pytest.param(None, 11.9, 0, id="default-fresh"),
        pytest.param(None, 12.1, 1, id="default-stale"),
        pytest.param("", 11.9, 0, id="empty-is-the-default"),
        pytest.param("2.5", 2.4, 0, id="custom-fresh"),
        pytest.param("2.5", 2.6, 1, id="custom-stale"),
        pytest.param("0", 0, 1, id="zero-disables"),
        pytest.param("soon", 1, 1, id="not-a-number"),
        pytest.param("-5", 1, 1, id="negative"),
        pytest.param("nan", 1, 1, id="nan"),
        pytest.param("inf", 1, 1, id="infinite"),
        pytest.param(None, None, 1, id="never-succeeded"),
        pytest.param(None, -1, 1, id="future-dated"),
    ],
)
def test_when_the_startup_run_happens(writer, monkeypatch, raw, hours, runs):
    if raw is not None:
        monkeypatch.setenv("BANCHILE_STARTUP_MIN_AGE_HOURS", raw)
    writer.last.return_value = None if hours is None else _success(hours)
    scraper = _Scraper()

    _start(scraper)

    assert scraper.runs == runs


@pytest.mark.parametrize("status", ["error", "partial", "needs_sign_in", "running"])
def test_a_later_run_that_did_not_succeed_runs(writer, status):
    """A skip would hide it on the dashboard behind "nothing is broken". One
    still `running` was killed, maybe after saving a new account's marker."""
    writer.last.return_value = _success(1, status)
    scraper = _Scraper()

    _start(scraper)

    assert scraper.runs == 1


@pytest.mark.parametrize("broken", ["last", "start", "finish"])
def test_a_failure_of_the_check_runs_the_scrape(writer, caplog, broken):
    writer.last.return_value = _success(1)
    error = RuntimeError("synthetic-password in a driver message")
    if broken == "last":
        writer.last.side_effect = error
    else:
        getattr(writer, broken).side_effect = [error, "run-2"]
    scraper = _Scraper()

    _start(scraper)

    assert scraper.runs == 1
    assert "startup freshness check failed" in caplog.text
    assert "synthetic-password" not in caplog.text


@pytest.mark.parametrize(("cached_by", "runs"), [(RUT, 0), (OTHER_RUT, 1)])
def test_another_accounts_success_does_not_count(writer, cached_by, runs):
    """After a RUT change the last success says nothing about the new account."""
    writer.last.return_value = _success(1)
    session = banchile_web._session_file()
    session.write_text("{}")
    session_account.write_account(session, cached_by)
    scraper = _Scraper()

    _start(scraper)

    assert scraper.runs == runs


def test_a_rut_change_the_cooldown_refused_still_runs(writer):
    """That run was `skipped`, so the old account's success is still the last
    outcome; its marker outlives its deleted session."""
    writer.last.return_value = _success(1)
    session_account.write_account(banchile_web._session_file(), OTHER_RUT)
    scraper = _Scraper()

    _start(scraper)

    assert scraper.runs == 1


def test_only_banchile_is_gated(writer):
    writer.last.return_value = _success(1)
    scraper = _Scraper("santander")

    _start(scraper, "santander")

    assert scraper.runs == 1
    writer.last.assert_not_called()


def test_a_manual_refresh_still_runs(writer):
    """A manual trigger and the daily job both call `run_scraper`."""
    writer.last.return_value = _success(1)
    scraper = _Scraper()

    asyncio.run(main.run_scraper(scraper))

    assert scraper.runs == 1


def test_a_one_off_run_is_not_gated(writer):
    """`SCRAPER_MODE=once` asks for a read now; only the login cooldown applies."""
    writer.last.return_value = _success(1)
    scraper = _Scraper()

    asyncio.run(main.run_all_once({"banchile": scraper}))

    assert scraper.runs == 1


def test_a_run_in_flight_gets_no_skipped_row(writer):
    """A manual trigger that got in first is the latest run, not a skip."""
    writer.last.return_value = _success(1)
    assert main._RUN_GUARD.claim("banchile", "run")
    try:
        _start(_Scraper())
    finally:
        main._RUN_GUARD.release("banchile")

    writer.start.assert_not_called()
