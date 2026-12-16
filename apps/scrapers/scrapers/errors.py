"""The standard error taxonomy of the scrapers, and where each detail may go.

A failure leaves up to three traces, each with its own rule:

1. The run message (`scraper_runs.error_message`, shown on the dashboard):
   only the `str()` of a `ScraperError` (or of `SignInRequired` /
   `RunSkipped`), written by the scraper itself and safe by construction.
   An unexpected exception enters it only as `safe_exception_summary(exc)`:
   its type name, plus an HTTP status when one is plain. Raw Playwright or
   HTTP text never does: it can quote typed credentials, URLs with tokens or
   response bodies. Raise the wrapper `from None` so the run keeps no chain.
2. The local log, which is trusted with tracebacks: `log_unexpected` writes
   one sanitized line (institution, stage and `safe_exception_summary`) at
   WARNING with `exc_info` (the service logs at INFO, so a DEBUG traceback
   is lost). The traceback itself is NOT sanitized: it can hold raw
   Playwright or httpx text (URLs with their queries, call logs, selectors
   quoting typed values). That is why it stays in the local log and never
   reaches the run message or a snapshot's meta.
3. The failure snapshot (Playwright scrapers only,
   `scrapers.backends.failure_snapshot`): screenshot, HTML and location of
   the tab when the leg failed, saved under the gitignored `local/`. A
   snapshot of a post-login stage shows the account data the page
   displayed; see that module for what is stripped and how it is kept.

Never in the run message or a snapshot's meta: credentials (RUT, clave,
passwords, tokens, cookies), raw exception text, and never a URL's query
string, fragment, userinfo or id-like path segments. A `location` is a host
and path (see `safe_location`) or an API path, nothing more.

`SignInRequired` and `RunSkipped` live in `scrapers.base` and keep their own
run statuses (`main.run_outcome`); they are re-exported here so this module
is the one import point for scraper errors.
"""

from __future__ import annotations

import logging
import re
from urllib.parse import unquote, urlsplit

from scrapers.base import RunSkipped, SignInRequired

__all__ = [
    "UNKNOWN_LOCATION",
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


# What `page_location` says when the tab's URL is unreadable: fine inside a
# message, but never a location of its own.
UNKNOWN_LOCATION = "an unknown page"

# Schemes whose "URL" is content or code, not a place: kept as the name only.
_OPAQUE_SCHEMES = frozenset({"data", "javascript", "blob"})
_ID_PLACEHOLDER = ":id"
# Any run of 4+ digits: a card last-4 or an account number inside a slug.
_DIGITS_ID_RE = re.compile(r"\d{4,}")
_UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.I)
_HEX_ID_RE = re.compile(r"^(?=[0-9a-f]*\d)[0-9a-f]{12,}$", re.I)
_TOKEN_RE = re.compile(r"^(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{20,}$")
_RUT_RE = re.compile(r"(?<![\d.])(\d{1,2}\.\d{3}\.\d{3}|\d{7,8})-?[\dkK](?![\d.])")
_EMAIL_RE = re.compile(r"[^@/\s]+@[^@/\s]+\.[A-Za-z]{2,}")
# Joins ids split by separators (card-like 0000-1234-..., dotted JWTs, base64).
_SEPARATORS_RE = re.compile(r"[._~+=\s-]")


def _is_id_segment(segment: str) -> bool:
    """A path segment that names one record or person: a run of 4+ digits, a
    uuid or hex id, an opaque token, or anything quoting a RUT or an e-mail."""
    text = unquote(segment)
    joined = _SEPARATORS_RE.sub("", text)
    return bool(
        _DIGITS_ID_RE.search(joined)
        or _UUID_RE.search(text)
        or _HEX_ID_RE.match(text)
        or _TOKEN_RE.match(joined)
        or _RUT_RE.search(text)
        or _EMAIL_RE.search(text)
    )


def safe_location(raw: str | None) -> str | None:
    """`raw` cut to host and path, with id-like path segments as `:id`.

    Dropped: scheme, userinfo (`user:pw@`), port, query, fragment and `;`
    path params. `data:`, `javascript:` and `blob:` URLs keep only the scheme
    name. Accepts a full URL, a protocol-relative `//host/path`, an already
    safe "host/path" or an API path; idempotent. Empty input and
    `UNKNOWN_LOCATION` give None.
    """
    if not raw or raw.strip() == UNKNOWN_LOCATION:
        return None
    text = raw.strip()
    scheme = text.split(":", 1)[0].lower() if ":" in text else ""
    if scheme in _OPAQUE_SCHEMES:
        return f"{scheme}:"
    text = text.split("#", 1)[0].split("?", 1)[0]
    try:
        parts = urlsplit(text)
    except ValueError:
        return None
    if parts.netloc:
        text = f"{parts.hostname or ''}{parts.path}"
    elif not parts.scheme or "@" in text.split("/", 1)[0]:
        # "user:pw@host/path" parses as scheme "user"; drop the userinfo.
        head, sep, rest = text.partition("/")
        text = head.rpartition("@")[2] + sep + rest
    # Path params can carry a session id (";jsessionid=...").
    text = text.split(";", 1)[0]
    # The host (first segment unless it is an API path) is never an id.
    host, *path = text.split("/")
    # A scheme-less "host:8443/path" parses with no netloc: drop the port here.
    host = re.sub(r":\d+$", "", host)
    text = "/".join(
        [host]
        + [_ID_PLACEHOLDER if segment and _is_id_segment(segment) else segment for segment in path]
    )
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

    def __repr__(self) -> str:
        return (
            f"{type(self).__name__}({self.message!r}, stage={self.stage!r}, "
            f"location={self.location!r})"
        )


class LoginError(ScraperError):
    """The login was rejected, or never reached the private site."""


class PageChangedError(ScraperError):
    """An element the scraper relies on is missing: the layout changed."""


class UpstreamError(ScraperError):
    """The site or API is unavailable: a 5xx, a maintenance page, a timeout."""


class PayloadError(ScraperError):
    """A response arrived but could not be parsed."""


def _http_status(exc: BaseException) -> int | None:
    """The HTTP status an exception plainly carries (httpx, requests), if any:
    an int in 100-599, so an unrelated `status` attribute never leaks in."""
    for holder in (exc, getattr(exc, "response", None)):
        for attr in ("status_code", "status"):
            value = getattr(holder, attr, None)
            if isinstance(value, int) and not isinstance(value, bool) and 100 <= value <= 599:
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
    """Log an unexpected exception's traceback locally, in one standard line.

    The line itself carries only the safe summary; the traceback (`exc_info`)
    keeps the raw text, which is why it goes to the local log only.
    """
    logger.warning(
        "%s: unexpected %s during %s",
        _one_line(institution),
        safe_exception_summary(exc),
        _one_line(stage) if stage else "the run",
        exc_info=exc,
    )


def _one_line(text: str) -> str:
    return " ".join(str(text).split())
