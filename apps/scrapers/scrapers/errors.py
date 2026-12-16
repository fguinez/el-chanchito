"""The standard error taxonomy of the scrapers, and where each detail may go.

A failure leaves up to three traces, each with its own rule:

1. The run message (`scraper_runs.error_message`, shown on the dashboard):
   only the `str()` of a `ScraperError` (or of `SignInRequired` /
   `RunSkipped`), written by the scraper itself and safe by construction.
   An unexpected exception enters it only as `safe_exception_summary(exc)`:
   its type name, plus an HTTP status when one is plain. Raw Playwright or
   HTTP text never does: it can quote typed credentials, URLs with tokens or
   response bodies. Raise the wrapper `from None` so the run keeps no chain.
2. The local log: the traceback of an unexpected exception, through
   `log_unexpected` (WARNING with `exc_info`; the service logs at INFO, so a
   DEBUG traceback is lost). This is the documented place tracebacks go.
3. The failure snapshot (Playwright scrapers only,
   `scrapers.backends.failure_snapshot`): screenshot, HTML and location of
   the tab when the leg failed, saved under the gitignored `local/`.

Never anywhere: credentials (RUT, clave, passwords, tokens, cookies), and
never a URL's query string or fragment. A `location` is a host and path (see
`safe_location`) or an API path, nothing more.

`SignInRequired` and `RunSkipped` live in `scrapers.base` and keep their own
run statuses (`main.run_outcome`); they are re-exported here so this module
is the one import point for scraper errors.
"""

from __future__ import annotations

import logging
from urllib.parse import urlsplit

from scrapers.base import RunSkipped, SignInRequired

__all__ = [
    "LoginError",
    "PageChangedError",
    "PayloadError",
    "RunSkipped",
    "ScraperError",
    "SignInRequired",
    "UpstreamError",
    "log_unexpected",
    "safe_exception_summary",
    "safe_location",
]


def safe_location(raw: str | None) -> str | None:
    """`raw` cut to host and path: no scheme, query, fragment or `;` path params.

    Accepts a full URL or an already safe "host/path"; idempotent.
    """
    if not raw:
        return None
    text = raw.split("#", 1)[0].split("?", 1)[0]
    try:
        parts = urlsplit(text)
    except ValueError:
        return None
    if parts.scheme and parts.netloc:
        text = f"{parts.hostname or ''}{parts.path}"
    # Path params can carry a session id (";jsessionid=...").
    text = text.split(";", 1)[0]
    return text or None


class ScraperError(RuntimeError):
    """A leg-fatal failure whose message is safe for the run record.

    `stage` names the step that failed ("login", "session", "fetch"...) and
    `location` where (a host and path, or an API path; sanitized here). Both
    can be filled in later by the code that knows them, e.g. the session
    wrapper setting the stage of an error raised deep inside it.
    """

    def __init__(
        self, message: str, *, stage: str | None = None, location: str | None = None
    ) -> None:
        super().__init__(message)
        self.message = message
        self.stage = stage
        self.location = location

    @property
    def location(self) -> str | None:
        return self._location

    @location.setter
    def location(self, value: str | None) -> None:
        self._location = safe_location(value)

    def __str__(self) -> str:
        details = []
        if self.stage:
            details.append(f"stage: {self.stage}")
        if self.location:
            details.append(f"at {self.location}")
        return f"{self.message} ({'; '.join(details)})" if details else self.message


class LoginError(ScraperError):
    """The login was rejected, or never reached the private site."""


class PageChangedError(ScraperError):
    """An element the scraper relies on is missing: the layout changed."""


class UpstreamError(ScraperError):
    """The site or API is unavailable: a 5xx, a maintenance page, a timeout."""


class PayloadError(ScraperError):
    """A response arrived but could not be parsed."""


def _http_status(exc: BaseException) -> int | None:
    """The HTTP status an exception plainly carries (httpx, requests), if any."""
    for holder in (exc, getattr(exc, "response", None)):
        for attr in ("status_code", "status"):
            value = getattr(holder, attr, None)
            if isinstance(value, int) and not isinstance(value, bool):
                return value
    return None


def safe_exception_summary(exc: BaseException) -> str:
    """What of an unexpected exception may enter a run message: its type name,
    plus its HTTP status when it carries one ("HTTPStatusError 503")."""
    status = _http_status(exc)
    name = type(exc).__name__
    return f"{name} {status}" if status is not None else name


def log_unexpected(
    logger: logging.Logger, institution: str, stage: str | None, exc: BaseException
) -> None:
    """Log an unexpected exception's traceback locally, in one standard line."""
    logger.warning(
        "%s: unexpected %s during %s",
        institution,
        type(exc).__name__,
        stage or "the run",
        exc_info=exc,
    )
