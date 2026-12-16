"""Tests for the shared scraper error taxonomy (`scrapers.errors`)."""

import logging
from types import SimpleNamespace

import pytest

from scrapers import base
from scrapers.errors import (
    LoginError,
    PageChangedError,
    PayloadError,
    RunSkipped,
    ScraperError,
    SignInRequired,
    UpstreamError,
    log_unexpected,
    safe_exception_summary,
    safe_location,
)


class TestSafeLocation:
    @pytest.mark.parametrize(
        ("raw", "expected"),
        [
            ("https://www.bancofalabella.cl/", "www.bancofalabella.cl/"),
            ("https://www.bancofalabella.cl/a/b?state=synthetic#frag", "www.bancofalabella.cl/a/b"),
            ("https://example.test/p/;jsessionid=synthetic?x=1", "example.test/p/"),
            ("example.test/p", "example.test/p"),
            ("/api/v1/balances?token=synthetic", "/api/v1/balances"),
            ("", None),
            (None, None),
        ],
    )
    def test_keeps_host_and_path_only(self, raw, expected):
        assert safe_location(raw) == expected

    def test_is_idempotent(self):
        once = safe_location("https://example.test/p;x?y")

        assert safe_location(once) == once


class TestScraperError:
    def test_renders_stage_and_location(self):
        error = ScraperError(
            "Synthetic failed", stage="login", location="https://example.test/p?q=secret"
        )

        assert str(error) == "Synthetic failed (stage: login; at example.test/p)"

    def test_omits_absent_parts(self):
        assert str(ScraperError("Synthetic failed")) == "Synthetic failed"
        assert str(ScraperError("Synthetic failed", stage="fetch")) == (
            "Synthetic failed (stage: fetch)"
        )
        assert str(ScraperError("Synthetic failed", location="/api/x")) == (
            "Synthetic failed (at /api/x)"
        )

    def test_stage_can_be_set_later(self):
        error = ScraperError("Synthetic failed")

        error.stage = "session"

        assert str(error) == "Synthetic failed (stage: session)"

    @pytest.mark.parametrize("kind", [LoginError, PageChangedError, UpstreamError, PayloadError])
    def test_kinds_share_the_base(self, kind):
        assert issubclass(kind, ScraperError) and issubclass(kind, RuntimeError)

    def test_reexports_the_base_statuses(self):
        assert SignInRequired is base.SignInRequired
        assert RunSkipped is base.RunSkipped


class TestSafeExceptionSummary:
    def test_type_name_only(self):
        error = RuntimeError("raw text quoting synthetic-password")

        assert safe_exception_summary(error) == "RuntimeError"

    def test_adds_a_plain_http_status(self):
        class HTTPStatusError(Exception):
            response = SimpleNamespace(status_code=503)

        error = HTTPStatusError("body")

        assert safe_exception_summary(error) == "HTTPStatusError 503"


class TestLogUnexpected:
    def test_logs_one_warning_with_the_traceback(self, caplog):
        logger = logging.getLogger("test-errors")
        try:
            raise ValueError("synthetic")
        except ValueError as exc:
            log_unexpected(logger, "Synthetic Bank", "session", exc)

        [record] = caplog.records
        assert record.levelno == logging.WARNING
        assert record.getMessage() == "Synthetic Bank: unexpected ValueError during session"
        assert record.exc_info is not None
