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
            ("https://login.portales.bancochile.cl/login", "login.portales.bancochile.cl/login"),
        ],
    )
    def test_keeps_host_and_path_only(self, raw, expected):
        assert safe_location(raw) == expected

    @pytest.mark.parametrize(
        ("raw", "expected"),
        [
            ("https://example.test/cuentas/00000000/detalle", "example.test/cuentas/:id/detalle"),
            ("https://example.test/c/1234", "example.test/c/:id"),
            ("https://example.test/cards/visa-1234", "example.test/cards/:id"),
            ("https://example.test/ACCT0000000/x", "example.test/:id/x"),
            ("https://example.test/c/123", "example.test/c/123"),
            (
                "https://example.test/goals/00000000-0000-4000-8000-000000000000/x",
                "example.test/goals/:id/x",
            ),
            ("https://example.test/t/0123456789abcdef", "example.test/t/:id"),
            ("https://example.test/t/Abc123Def456Ghi789Jkl0", "example.test/t/:id"),
            ("https://example.test/rut/11.111.111-1", "example.test/rut/:id"),
            ("https://example.test/rut/11111111-K/resumen", "example.test/rut/:id/resumen"),
            ("https://example.test/u/someone@example.test", "example.test/u/:id"),
            ("https://example.test/u/someone%40example.test/p", "example.test/u/:id/p"),
            ("/api/v1/products/12345/movements", "/api/v1/products/:id/movements"),
            ("https://example.test/c/0000-1234-0000-1234", "example.test/c/:id"),
            ("https://example.test/c/0000.1234_0000~1234/x", "example.test/c/:id/x"),
            (
                "https://example.test/s/synthHeader0.synthPayload1_x-y.synthSig2",
                "example.test/s/:id",
            ),
            ("https://example.test/t/synthToken0synthToken1%2Bsynth%3D%3D", "example.test/t/:id"),
            ("https://example.test/c/0000%201234%200000%201234", "example.test/c/:id"),
            ("https://example.test/v1.2/app-v2/x", "example.test/v1.2/app-v2/x"),
            (
                "https://api2.synthetic-bank-example.test/x/1234",
                "api2.synthetic-bank-example.test/x/:id",
            ),
            ("api2.synthetic-bank-example.test/x", "api2.synthetic-bank-example.test/x"),
            (
                "https://example.test/estado-de-cuenta/resumen",
                "example.test/estado-de-cuenta/resumen",
            ),
        ],
    )
    def test_hides_id_segments(self, raw, expected):
        assert safe_location(raw) == expected

    @pytest.mark.parametrize(
        ("raw", "expected"),
        [
            ("https://synthetic-user:synthetic-pw@example.test:8443/p", "example.test/p"),
            ("synthetic-user:synthetic-pw@example.test/p", "example.test/p"),
            ("synthetic-user@example.test/p", "example.test/p"),
            ("//example.test/p/1234?x=1", "example.test/p/:id"),
            ("example.test:8443/app/x", "example.test/app/x"),
            ("data:text/html;base64,c3ludGhldGlj", "data:"),
            ("javascript:alert('synthetic')", "javascript:"),
            ("BLOB:https://example.test/00000000-0000-4000-8000-000000000000", "blob:"),
        ],
    )
    def test_drops_userinfo_and_opaque_schemes(self, raw, expected):
        assert safe_location(raw) == expected

    @pytest.mark.parametrize("raw", ["an unknown page", "  ", "?q=1", "#frag"])
    def test_no_location(self, raw):
        assert safe_location(raw) is None

    @pytest.mark.parametrize(
        "raw",
        [
            "https://example.test/p;x?y",
            "https://example.test/c/00000000/x",
            "synthetic-user:synthetic-pw@example.test/p",
            "//example.test/p",
            "data:text/plain,x",
            "example.test/:id/x",
        ],
    )
    def test_is_idempotent(self, raw):
        once = safe_location(raw)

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

    def test_unknown_page_is_no_location(self):
        error = ScraperError("Synthetic failed", stage="login", location="an unknown page")

        assert error.location is None
        assert str(error) == "Synthetic failed (stage: login)"

    def test_repr_includes_stage_and_location(self):
        error = LoginError("Synthetic failed", stage="login", location="https://example.test/p?q=1")

        assert repr(error) == (
            "LoginError('Synthetic failed', stage='login', location='example.test/p')"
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

    @pytest.mark.parametrize("status", [0, 42, 99, 600, 12345678, True])
    def test_ignores_a_status_outside_http_range(self, status):
        class SyntheticError(Exception):
            def __init__(self, status: int) -> None:
                super().__init__("body")
                self.status = status

        error = SyntheticError(status)

        assert safe_exception_summary(error) == "SyntheticError"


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

    def test_the_line_carries_the_safe_summary_only(self, caplog):
        class HTTPStatusError(Exception):
            response = SimpleNamespace(status_code=502)

        logger = logging.getLogger("test-errors")
        exc = HTTPStatusError("https://example.test/p?token=synthetic-secret")

        log_unexpected(logger, "Synthetic\nBank", "fetch\r\nforged", exc)

        [record] = caplog.records
        assert record.getMessage() == (
            "Synthetic Bank: unexpected HTTPStatusError 502 during fetch forged"
        )
        assert "synthetic-secret" not in record.getMessage()
