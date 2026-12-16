"""Self-contained Tarjeta Lider Bci web session (real Chrome over CDP).

Tarjeta Lider Bci (the retailcard.cl credit card co-branded by BCI) exposes no
public/open-banking API for individuals, and `fintself` doesn't cover it, so the
figures are read off the post-login SPA (https://www.liderbciserviciosfinancieros.cl):

  * the "Mi Tarjeta -> Saldos" page: the CLP "Nacional" and USD "Internacional"
    cupos (Autorizado/Utilizado/Disponible), plus the card product name and the
    masked number's last4;
  * the "Mi Tarjeta -> Movimientos" page: the Nacionales (CLP) charges, read
    per page across the pager;
  * the portal's own read-only API, from inside the signed-in tab
    (`bci_lider_billing`): the USD card's dollar rate, the last billed period's
    figures and the past statements.

Auth (why a real Chrome driven over CDP): the login sits behind a Cloudflare
Turnstile that passes invisibly ONLY for a genuine browser. A Playwright-launched
Chromium (headless or headed) gets an unsolvable interactive "Verifique que es un
ser humano" check, and a captured session doesn't survive headless reuse (the auth
token lives in tab-scoped sessionStorage and Cloudflare rebinds on a fresh browser).
So both sign-in and scraping drive a *genuine* Chrome: an ordinary OS process on a
debug port (`_launch_real_chrome`, built on the shared `real_chrome` helpers), not
a Playwright-launched browser. Playwright connects over CDP only to autofill the
login (Turnstile then clears invisibly, or after the human ticks the check, which
we never do) and to read pages.

`scrape_card` runs in one of two modes:
  * managed (default, fully unattended): it launches a headed Chrome, signs in via
    autofill, scrapes, and closes it. Needs a machine with a display (Cloudflare
    blocks headless), so not the headless Docker container.
  * reuse: when `LIDER_BCI_CDP_URL` points at an already-running debuggable Chrome
    (`make bci-lider-login`, or one you manage), it drives that and leaves it open.
Either way it reuses an already-signed-in tab or re-logs-in via autofill, and
raises `BciLiderSessionError` when Chrome is unreachable, or its subclass
`BciLiderSignInRequired` (a `needs_sign_in` run) when sign-in can't complete.

Account binding: nothing is read from a tab signed in to another account than
LIDER_BCI_RUT. The managed profile carries a `session_account` marker and is
deleted before launch when it isn't this RUT's (e.g. the RUT changed in the
dashboard). A tab this run did not sign in itself must also show this RUT as
the portal's signed-in `user` (compared inside the page, so the id never
reaches Python): a mismatch resets the managed profile and signs in afresh,
and in reuse mode (the user's own Chrome, never wiped) refuses the run asking
for a sign-out and `make bci-lider-login`.

Design note (why DOM scraping, not the XHR API): the balances are bootstrapped
into the Angular app state at login and never re-fetched on a route change, and
the movements endpoint (POST api-ssff.retailcard.cl/.../movfacturarpesos) needs
its request payload and session token reverse-engineered. Reading the rendered
text keeps every figure anchored on its own `$`/`US$` label (a drift records
nothing rather than a wrong number) and mirrors `banchile_web.py`, with all the
interpretation isolated in pure, unit-tested helpers so the source can be swapped
for the XHR endpoint later without touching the mapping. The billing reads
(rate, statements) do use the API, from inside the tab: see
`bci_lider_billing`.
"""

import datetime
import importlib.util
import logging
import os
import re
import socket
import subprocess
import time
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlparse

from product_model import CreditCardAttributes, CreditCardMetrics
from scrapers import session_account
from scrapers.backends import real_chrome
from scrapers.backends.bci_lider_billing import (
    PORTAL_HOST,
    LiderStatement,
    billing_metrics,
    read_billing,
)
from scrapers.backends.failure_snapshot import page_location, save_failure_snapshot
from scrapers.base import ScrapedExchangeRate, ScrapedProduct, SignInRequired
from scrapers.errors import ScraperError, log_unexpected, safe_exception_summary

logger = logging.getLogger(__name__)

# --- Portal entry points / routes ---------------------------------------------
LOGIN_URL = "https://www.liderbciserviciosfinancieros.cl/login"
BALANCES_URL = "https://www.liderbciserviciosfinancieros.cl/private-home/my-card/balances"
MOVEMENTS_URL = "https://www.liderbciserviciosfinancieros.cl/private-home/my-card/movements"

INSTITUTION = "bci_lider"
# The name the logs use (`INSTITUTION` names the failure snapshots).
_LOG_NAME = "BciLider"

# apps/scrapers/, resolved from this file so cwd doesn't matter.
_APP_DIR = Path(__file__).resolve().parents[2]

# Real-Chrome / CDP flow. The portal's login is behind a Cloudflare Turnstile that
# passes invisibly ONLY for a genuine browser: a Playwright-launched Chromium gets
# an unsolvable interactive check, and a captured session doesn't survive headless
# reuse (the auth token lives in tab-scoped sessionStorage and Cloudflare rebinds
# on a fresh browser). So both sign-in and scraping run against a real Chrome (an
# ordinary OS process on a debug port, not driven by Playwright); Playwright only
# connects over CDP to autofill the login and read pages. A dedicated profile keeps
# it isolated from the user's main Chrome.
CDP_URL_ENV = "LIDER_BCI_CDP_URL"
_DEFAULT_CDP_PORT = 9222
_CHROME_PROFILE = _APP_DIR / ".bci_lider_chrome_profile"
_CHROME_PATH_ENV = "LIDER_BCI_CHROME_PATH"
# Budget for a scrape that may need to (re-)log in via autofill first.
_LOGIN_WAIT_S = 120


def _cdp_port() -> int:
    return int(os.environ.get("LIDER_BCI_CDP_PORT", _DEFAULT_CDP_PORT))


_CHROME_EXITED_HINT = (
    "It exits at once when another Chrome already uses the Lider profile "
    "(close that one), and when its window is closed."
)


def _launch_real_chrome(port: int, url: str, offscreen: bool = False) -> subprocess.Popen:
    """Launch a genuine Chrome with remote debugging on `port`, opening `url`.

    `offscreen` parks the window off-screen and stops Chrome throttling a window it
    thinks is hidden, so a managed scrape doesn't flash a visible window; it stays a
    real headed browser (Cloudflare still passes). Managed mode falls back to a
    visible window if the off-screen launch misbehaves. Interactive sign-in
    (`save_login_session`) always launches visible so a human can see it.
    """
    try:
        exe = real_chrome.find_chrome(_CHROME_PATH_ENV)
        return real_chrome.launch_chrome(
            exe, port=port, profile_dir=_CHROME_PROFILE, url=url, offscreen=offscreen
        )
    except real_chrome.ChromeNotFoundError as exc:
        raise BciLiderWebError(str(exc)) from None
    except real_chrome.ChromeLaunchError as exc:
        # The helper's message has no path; name the setting that holds one.
        raise BciLiderWebError(f"{exc} Check {_CHROME_PATH_ENV}.") from None


# Timeouts (ms). We drive a real Chrome over CDP, so no browser-context tuning
# (user agent, viewport, locale) is needed here: it's the user's genuine Chrome.
LOGIN_TIMEOUT = 60000  # login round-trip / route navigation can be slow
RENDER_TIMEOUT_MS = 30000  # budget to poll a page's async widget into the DOM
MAX_MOVEMENT_PAGES = 20  # hard cap on the pager loop (10 rows/page)

# --- Selectors (each a fallback list; SPA markup drifts) ----------------------
# Sign-in happens in a genuine Chrome (over CDP): we autofill the RUT + clave and
# click Ingresar, but only submit once Cloudflare Turnstile has issued its token
# (invisibly for a real browser, or after the human ticks the check). We never
# tick the check ourselves.
_RUT_SELECTORS = [
    'input[placeholder="Rut"]',
    'input[placeholder*="Rut"]',
    'input[formcontrolname="rut"]',
    'input[type="text"]:visible',
]
_PASSWORD_SELECTORS = [
    'input[type="password"]:visible',
    'input[placeholder*="Clave"]',
    'input[formcontrolname="password"]',
]
_SUBMIT_SELECTORS = [
    'button[type="submit"]:visible',
    'button:has-text("Ingresar")',
]
# Length of the Cloudflare Turnstile token; > 0 means the check has passed.
_TURNSTILE_TOKEN_JS = (
    "() => { const el = document.querySelector("
    '\'input[name="cf-turnstile-response"],textarea[name="cf-turnstile-response"]\');'
    " return el ? (el.value || '').length : 0; }"
)
_POPUP_CLOSE_SELECTORS = [
    "button[aria-label='Close']",
    "[aria-label='Cerrar']",
    "button.close",
    ".modal-close",
    ".close-modal",
    "button.mat-dialog-close",
    "[mat-dialog-close]",
]

# --- Pure helpers (unit-tested; no browser) -----------------------------------

# A Chilean-formatted amount: 1.234.567 with optional ,dd decimals.
_AMT = r"([\d.]{1,15}(?:,\d{1,2})?)"

# The "Saldos de tu tarjeta" table renders one row per currency, three amounts
# in Autorizado / Utilizado / Disponible order (values below are synthetic):
#     Nacional        $2.500.000   $1.000.000   $1.500.000
#     Internacional   US$1.234,56  US$234,56    US$1.000,00
# CLP is anchored on a bare "$", USD on "US$", so one is never read as the other.
_NACIONAL_RE = re.compile(
    r"nacional\s+\$\s?" + _AMT + r"\s+\$\s?" + _AMT + r"\s+\$\s?" + _AMT, re.I
)
_INTERNACIONAL_RE = re.compile(
    r"internacional\s+US\$\s?" + _AMT + r"\s+US\$\s?" + _AMT + r"\s+US\$\s?" + _AMT,
    re.I,
)
# "Lider Bci Tradicional\nTarjeta N° XXXX XXXX XXXX 1234": the product name is the
# line above, the last4 the trailing digit run after the masked groups.
_CARD_NAME_RE = re.compile(r"([^\n]+?)\s*\n\s*Tarjeta\s+N[°º]", re.I)
_LAST4_RE = re.compile(r"Tarjeta\s+N[°º][^\n]*?(\d{4})\s*(?:\n|$)", re.I)

# One movements row: date, description, an optional "NN/NN" cuotas token, then the
# CLP amount anchored on "$". Charges carry no sign; a credit/abono (e.g. the card
# payment) is marked with a "-" that the portal prints *after* the "$" ("$-999.999"),
# so both placements are accepted. Anchored to a line so the greedy description
# can't swallow rows.
_MOVEMENT_RE = re.compile(
    r"^\s*(\d{1,2}/\d{1,2}/\d{4})\s+"  # 1: date
    r"(.+?)"  # 2: description (lazy)
    r"(?:\s+(\d{1,2}/\d{1,2}))?"  # 3: cuotas (optional)
    r"\s+(-?\s*\$\s?-?\s?[\d.]{1,15})\s*$",  # 4: monto (sign either side of "$")
    re.M,
)
_MOVEMENTS_START_RE = re.compile(r"tienda\s*/\s*descripci[oó]n.*?monto", re.I | re.S)
_MOVEMENTS_END_RE = re.compile(r"mostrando\s+p[aá]gina", re.I)


def parse_amount(raw: str | None) -> float | None:
    """Parse a Chilean-formatted CLP/USD amount into a float (keeps decimals).

    Handles ``$1.234.567``, ``US$1.234,56``, ``$ 999.999`` and ``1.234,00``
    (comma = decimal separator). Returns None when there's no digit to parse.
    """
    if not raw:
        return None
    cleaned = re.sub(r"(?i)US\$|USD|CLP|\$|\s", "", raw.strip())
    if "," in cleaned:  # comma is the decimal separator
        cleaned = cleaned.replace(".", "").replace(",", ".")
    else:  # dots are thousands separators
        cleaned = cleaned.replace(".", "")
    if not re.search(r"\d", cleaned):
        return None
    try:
        return float(cleaned)  # float() carries a leading "-"
    except ValueError:
        logger.warning("Could not parse amount: %r", raw)
        return None


def parse_clp(raw: str | None) -> int | None:
    """Parse a Chilean-formatted CLP amount into whole pesos (rounds decimals)."""
    value = parse_amount(raw)
    return round(value) if value is not None else None


def card_saldos_from_text(text: str | None) -> dict[str, dict[str, float]]:
    """Read the card cupos per currency off the "Saldos" page text.

    Returns e.g. (synthetic) ``{"CLP": {"available": 1500000.0, "limit":
    2500000.0, "owed": 1000000.0}, "USD": {"available": 1000.0, "limit":
    1234.56, "owed": 234.56}}`` (a currency appears only when its whole row parses).
    Autorizado -> ``limit``, Utilizado -> ``owed``, Disponible -> ``available``.
    Returns ``{}`` when nothing parses.
    """
    if not text:
        return {}
    result: dict[str, dict[str, float]] = {}
    for currency, pattern in (("CLP", _NACIONAL_RE), ("USD", _INTERNACIONAL_RE)):
        match = pattern.search(text)
        if match is None:
            continue
        autorizado, utilizado, disponible = (parse_amount(g) for g in match.groups())
        if disponible is None:
            continue
        entry: dict[str, float] = {"available": disponible}
        if autorizado is not None:
            entry["limit"] = autorizado
        if utilizado is not None:
            entry["owed"] = utilizado
        result[currency] = entry
    return result


def card_last4_from_text(text: str | None) -> str | None:
    """The card's last four digits from "Tarjeta N° XXXX XXXX XXXX 1234"."""
    if not text:
        return None
    match = _LAST4_RE.search(text)
    return match.group(1) if match else None


def card_name_from_text(text: str | None) -> str | None:
    """The card product name printed above "Tarjeta N°" (e.g. "Lider Bci Tradicional")."""
    if not text:
        return None
    match = _CARD_NAME_RE.search(text)
    return match.group(1).strip() if match else None


def card_products_from_text(text: str | None) -> list[ScrapedProduct]:
    """Shape the "Saldos" page text into credit_card ScrapedProducts (CLP + USD).

    Disponible -> ``metrics.available``, Autorizado -> ``metrics.limit``,
    Utilizado -> ``metrics.owed`` (net worth prefers it, falling back to
    limit − available). The masked number's last4 and the product name ride
    along as attributes, shared by both currencies. Returns [] when nothing
    parses (recorded as a run warning by the caller).
    """
    saldos = card_saldos_from_text(text)
    if not saldos:
        logger.warning("BciLider: no card cupos found on the Saldos page")
        return []

    last4 = card_last4_from_text(text)
    brand = card_name_from_text(text)
    attributes = (
        CreditCardAttributes(last4=last4, brand=brand)
        if (last4 is not None or brand is not None)
        else None
    )

    products: list[ScrapedProduct] = []
    for currency in ("CLP", "USD"):
        data = saldos.get(currency)
        if not data:
            continue
        limit = data.get("limit")
        owed = data.get("owed")
        logger.info(
            "BciLider credit_card balance: %s available %s (limit %s, owed %s)",
            currency,
            f"{data['available']:,.2f}",
            f"{limit:,.2f}" if limit is not None else "n/a",
            f"{owed:,.2f}" if owed is not None else "n/a",
        )
        products.append(
            ScrapedProduct(
                institution=INSTITUTION,
                kind="credit_card",
                currency=currency,
                name=brand,  # the card product name, e.g. "Lider Bci Tradicional"
                attributes=attributes,
                metrics=CreditCardMetrics(available=data["available"], limit=limit, owed=owed),
            )
        )
    return products


def _parse_date_ddmmyyyy(raw: str) -> datetime.date | None:
    """Parse a "DD/MM/YYYY" date; None when it isn't a real date."""
    match = re.match(r"(\d{1,2})/(\d{1,2})/(\d{4})", raw)
    if match is None:
        return None
    day, month, year = (int(part) for part in match.groups())
    try:
        return datetime.date(year, month, day)
    except ValueError:
        return None


def movements_from_text(text: str | None) -> list[dict]:
    """Parse the Nacionales (CLP) movements table into raw movement dicts.

    Each dict is ``{"date": date, "description": str, "cuotas": str|None,
    "amount": int}`` where ``amount`` is negative for a charge (the common case)
    and positive for a credit/abono (a "-" on the Monto). Only the region
    between the table header and the "Mostrando Página" pager is scanned, so the
    surrounding chrome can't be read as rows. Returns [] when nothing parses.
    """
    if not text:
        return []
    start = _MOVEMENTS_START_RE.search(text)
    region = text[start.end() :] if start else text
    end = _MOVEMENTS_END_RE.search(region)
    if end:
        region = region[: end.start()]

    movements: list[dict] = []
    for match in _MOVEMENT_RE.finditer(region):
        date_raw, description, cuotas, monto_raw = match.groups()
        tx_date = _parse_date_ddmmyyyy(date_raw)
        pesos = parse_clp(monto_raw)
        if tx_date is None or pesos is None:
            continue
        # The Monto is what the card charged, so flipping its sign gives the
        # movement: a charge becomes an expense, a "-" abono becomes a credit.
        amount = -pesos
        movements.append(
            {
                "date": tx_date,
                "description": description.strip(),
                "cuotas": cuotas or None,
                "amount": amount,
            }
        )
    return movements


# --- Browser plumbing ---------------------------------------------------------


@dataclass
class BciLiderCardResult:
    """What a Lider Bci session scraped in one login.

    `products` are the typed credit_card observations (CLP + USD), `movements`
    the raw Nacionales charge dicts (the institution scraper converts them to
    `ScrapedTransaction`s), and `warnings` flag partial coverage (e.g. the Saldos
    page never rendered) so the run records `partial` instead of failing.
    `exchange_rates` holds the USD card's rate and `statements` the statements
    read off their PDFs (`bci_lider_billing`), whose figures also fill the CLP
    card's statement metrics.
    """

    products: list[ScrapedProduct] = field(default_factory=list)
    movements: list[dict] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    exchange_rates: list[ScrapedExchangeRate] = field(default_factory=list)
    statements: list[LiderStatement] = field(default_factory=list)


# Managed runs launch their own Chrome on the debug port, so after a manual
# sign-in the scraper must be pointed at that Chrome instead.
_REUSE_HINT = f"then set {CDP_URL_ENV} so scrapes reuse that Chrome."


# Every message below is safe for `scraper_runs.error_message`: no RUT, clave,
# account id, Chrome path, CDP websocket URL or figure. See `scrapers.errors`.


class BciLiderWebError(ScraperError):
    """Raised when the Lider Bci web session hits an unexpected page/layout."""


class BciLiderSessionError(ScraperError):
    """Raised when the debuggable Chrome is unreachable or sign-in didn't complete.

    `submitted` is True once this run sent the clave and the sign-in was not
    confirmed (a rejection, a tab or Chrome lost before /private-home): a
    possibly wrong clave sent again in the same run would only push toward
    the bank's lockout, so the managed retry never does. A sign-in that did
    land proved the clave right, so a later failure may sign in again.
    """

    def __init__(
        self,
        message: str,
        *,
        submitted: bool = False,
        stage: str | None = None,
        location: str | None = None,
    ) -> None:
        super().__init__(message, stage=stage, location=location)
        self.submitted = submitted


class BciLiderAccountMismatch(BciLiderSessionError):
    """The managed profile's portal tab was signed in to another account (or
    one that could not be confirmed): the profile is reset and signed in
    afresh, never read."""


class BciLiderAccountFormatError(BciLiderSessionError):
    """The portal named another account right after this run signed in with
    LIDER_BCI_RUT: more likely its account id format changed than a wrong
    account. Never retried, never resets the profile, never resends the clave."""


# Its message, shared by the scrape and `make bci-lider-login`.
_ACCOUNT_FORMAT_MESSAGE = (
    "BciLider: right after signing in with LIDER_BCI_RUT the portal reported another "
    "account; its account id format has likely changed, so nothing was read. The "
    "account check in bci_lider_web needs updating."
)


class BciLiderSignInRequired(BciLiderSessionError, SignInRequired):
    """Chrome was reachable but the portal stayed signed out: a human must sign in.

    `submitted` is True when the clave was sent and the portal rejected it.
    """


def _first_visible(page, selectors: list[str], timeout: int = 5000):
    """Wait for the first of `selectors` to become visible; return it or None."""
    per_selector = max(1000, timeout // len(selectors)) if selectors else timeout
    for selector in selectors:
        try:
            element = page.locator(selector).first
            element.wait_for(state="visible", timeout=per_selector)
            return element
        except Exception:
            continue
    return None


def _click_first(page, selectors: list[str], timeout: int = 5000) -> bool:
    element = _first_visible(page, selectors, timeout)
    if element is None:
        return False
    try:
        element.click()
        return True
    except Exception:
        try:  # JS click as a fallback for overlay-covered elements
            page.evaluate("el => el.click()", element)
            return True
        except Exception:
            return False


def _find_page_matching(browser, needle: str):
    """The first open page whose URL contains `needle`, or None."""
    return real_chrome.find_page(browser, lambda url: needle in url)


def _find_authenticated_page(browser, deadline: float):
    """Poll the CDP-connected browser for a page in the private area; None on timeout."""
    while time.monotonic() < deadline:
        page = _find_page_matching(browser, "/private-home")
        if page is not None:
            return page
        time.sleep(2)
    return None


# Whether the portal's signed-in customer (`user` in the tab's sessionStorage,
# the id its API takes as `rut`) is the expected RUT, compared inside the page
# so the id never reaches Python: "match", "mismatch", or "unknown". Separators
# and leading zeros are ignored. The id matches as the full RUT (`full`, check
# digit included) or as its bare digits (`body`); an id equal to `body` whose
# last digit is itself a valid mod-11 check digit of the rest could also be
# another account's full RUT, so it is "unknown", never a match. A tab with no
# id is "unknown" too.
_ACCOUNT_CHECK_JS = """
({full, body}) => {
  let user = null;
  try { user = sessionStorage.getItem('user'); } catch (e) { return 'unknown'; }
  const id = String(user || '').replace(/[^0-9kK]/g, '').toUpperCase().replace(/^0+/, '');
  if (!id) return 'unknown';
  if (id === full) return 'match';
  if (id !== body) return 'mismatch';
  const checkDigit = (digits) => {
    let total = 0;
    let factor = 2;
    for (let i = digits.length - 1; i >= 0; i--) {
      total += Number(digits[i]) * factor;
      factor = factor === 7 ? 2 : factor + 1;
    }
    const rest = 11 - (total % 11);
    return rest === 11 ? '0' : rest === 10 ? 'K' : String(rest);
  };
  const head = id.slice(0, -1);
  const carriesCheckDigit = /^[0-9]+$/.test(head) && checkDigit(head) === id.slice(-1);
  return carriesCheckDigit ? 'unknown' : 'match';
}
"""


def _account_check(page, rut: str) -> str:
    """`_ACCOUNT_CHECK_JS`'s verdict for `rut` on `page`; "unknown" on failure
    or when `rut` has no check digit to compare a full id with."""
    canonical = session_account.normalize(rut)
    if "-" not in canonical:
        return "unknown"
    full = canonical.replace("-", "")
    try:
        verdict = page.evaluate(_ACCOUNT_CHECK_JS, {"full": full, "body": full[:-1]})
    except Exception:
        return "unknown"
    return verdict if verdict in ("match", "mismatch") else "unknown"


def _verify_account(page, rut: str | None, *, signed_in_now: bool, managed: bool) -> None:
    """Refuse a tab signed in to another account than `rut`.

    A tab this run signed in itself (autofill with `rut`) may show no id; one
    it found signed in must show `rut`. Managed mode raises
    `BciLiderAccountMismatch` (the caller resets the profile); reuse mode,
    whose Chrome is the user's, asks for a sign-out instead. Without a RUT
    there is no account to compare.
    """
    if not rut:
        return
    verdict = _account_check(page, rut)
    if verdict == "match" or (verdict == "unknown" and signed_in_now):
        return
    if verdict == "mismatch" and signed_in_now:
        logger.error("BciLider: the portal's account id did not match right after sign-in")
        raise BciLiderAccountFormatError(_ACCOUNT_FORMAT_MESSAGE)
    what = (
        "is signed in to another account than LIDER_BCI_RUT"
        if verdict == "mismatch"
        else "did not show which account it is signed in to"
    )
    if managed:
        raise BciLiderAccountMismatch(f"BciLider: the Chrome profile {what}; nothing was read.")
    raise BciLiderSignInRequired(
        f"BciLider: the Chrome at {CDP_URL_ENV} {what}; nothing was read. Sign out of "
        "the portal in that Chrome, then run `make bci-lider-login`."
    )


# How long a tab found signed in gets to show its account (or bounce to
# /login) before an unknown one is refused.
_ACCOUNT_SETTLE_S = 10


def _confirm_account(
    page,
    rut: str | None,
    password: str | None,
    deadline: float,
    *,
    signed_in_now: bool,
    managed: bool,
) -> None:
    """`_verify_account`, after giving a tab this run did not sign in a few
    seconds to show its account: a slow route guard may still bounce it to
    /login, which then signs in with `rut` like any expired session."""
    if rut and not signed_in_now:
        settle = min(deadline, time.monotonic() + _ACCOUNT_SETTLE_S)
        while _account_check(page, rut) == "unknown" and time.monotonic() < settle:
            if "/login" in (page.url or ""):
                _login_via_autofill(page, rut, password, deadline)
                signed_in_now = True
                break
            page.wait_for_timeout(500)
    _verify_account(page, rut, signed_in_now=signed_in_now, managed=managed)


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OSError:
        return True  # it exists, owned by someone else
    return True


def _profile_in_use(profile: Path) -> bool:
    """Whether a live Chrome holds `profile`, whatever its debug port.

    POSIX Chrome keeps a `SingletonLock` symlink to `<hostname>-<pid>` in the
    profile while it runs; a lock naming a dead pid on this host is stale.
    Anything unreadable, or another host's lock, counts as held. On Windows
    Chrome keeps `lockfile` open, so it cannot be deleted while it runs.
    """
    if real_chrome.is_windows():
        lockfile = profile / "lockfile"
        try:
            lockfile.unlink()
        except FileNotFoundError:
            return False
        except OSError:
            return True
        return False
    lock = profile / "SingletonLock"
    try:
        target = os.readlink(lock)
    except FileNotFoundError:
        return False
    except OSError:
        return True
    host, _, pid = target.rpartition("-")
    if host != socket.gethostname() or not pid.isdigit():
        return True
    return _pid_alive(int(pid))


def _reset_profile() -> None:
    """Delete the managed Chrome profile and its account marker; refuses
    while a Chrome still holds the profile (its lock), whatever its port."""
    if _CHROME_PROFILE.exists() and _profile_in_use(_CHROME_PROFILE):
        raise BciLiderSessionError(
            "BciLider: a Chrome is still using the Lider profile, which must be reset "
            "for another account; close that Chrome and run again."
        )
    session_account.discard(_CHROME_PROFILE, directory=True)
    if _CHROME_PROFILE.exists() or session_account.marker_path(_CHROME_PROFILE).exists():
        raise BciLiderSessionError(
            "BciLider: could not reset the Chrome profile of another account; delete "
            f"{_CHROME_PROFILE.name} (in apps/scrapers) and run again."
        )


def _prepare_profile(rut: str | None) -> None:
    """Reset the managed profile when it isn't tied to `rut` (the RUT changed,
    or it predates account markers), so no session of another account loads."""
    if not rut or not _CHROME_PROFILE.exists():
        return
    if session_account.belongs_to(_CHROME_PROFILE, rut):
        return
    logger.info("BciLider: the Chrome profile is not tied to this account; resetting it")
    _reset_profile()


def _fill_by_keystrokes(page, selectors: list[str], value: str, timeout: int) -> bool:
    """Type `value` into the first matching field with real keystrokes; False
    when no field matched.

    `.fill()` sets the DOM value without driving Angular's reactive form or the
    RUT input mask, leaving the form model empty and Ingresar inert; typing
    character by character (plus a blur) is what registers the value.
    """
    field = _first_visible(page, selectors, timeout=timeout)
    if field is None:
        return False
    field.click()
    field.fill("")  # clear any prior value before typing
    field.press_sequentially(value, delay=60)
    field.press("Tab")  # blur triggers Angular validation
    return True


def _submit_enabled(page) -> bool:
    try:
        return bool(
            page.evaluate(
                "() => { const b = [...document.querySelectorAll('button')]"
                ".find(x => /ingresar/i.test(x.textContent || ''));"
                " return b ? !b.disabled : false; }"
            )
        )
    except Exception:
        return False


def _autofill_and_submit(page, rut: str | None, password: str | None, deadline: float) -> bool:
    """Type the RUT + clave, click Ingresar once submittable; return whether it did.

    Submits only when the Cloudflare Turnstile token is present AND Ingresar is
    enabled. The token appears invisibly for a genuine browser or after the human
    ticks the "Verifique que es un ser humano" check; we never tick it ourselves.
    If it never clears, we never submit (the caller then times out) and return False.
    """
    box = "RUT box"
    try:
        if rut and not _fill_by_keystrokes(page, _RUT_SELECTORS, rut, timeout=15000):
            logger.info("BciLider: no RUT box on the login page (%s)", page_location(page))
        box = "clave box"
        if password and not _fill_by_keystrokes(page, _PASSWORD_SELECTORS, password, timeout=8000):
            logger.info("BciLider: no clave box on the login page (%s)", page_location(page))
    except Exception as exc:
        # Its text and traceback can quote the keystrokes being typed: the
        # type alone is logged, never `exc_info`.
        logger.info(
            "BciLider: typing into the %s failed (%s); finish the login in the window",
            box,
            type(exc).__name__,
        )

    while time.monotonic() < deadline:
        try:
            if page.evaluate(_TURNSTILE_TOKEN_JS) and _submit_enabled(page):
                if not _click_first(page, _SUBMIT_SELECTORS, timeout=5000):
                    return False
                logger.info("BciLider: submitted the login (Turnstile token present)")
                return True
        except Exception:
            pass
        page.wait_for_timeout(1000)
    return False


def save_login_session(
    rut: str | None = None,
    password: str | None = None,
    timeout_s: int = 600,
) -> str:
    """Launch a real Chrome, sign in via CDP-driven autofill, and leave it running.

    A Playwright-launched browser can't clear the portal's Cloudflare check, so a
    *genuine* Chrome (an ordinary OS process on a debug port, not a Playwright-driven
    browser) is opened; Playwright connects over CDP and autofills the RUT + clave
    and clicks Ingresar once Turnstile has issued its token. For a genuine browser
    that token appears invisibly, so no human action is needed; if Cloudflare instead
    shows the "Verifique que es un ser humano" check, the human ticks it (we never
    do) and the submit fires automatically. The Chrome is left running so scraping
    (LIDER_BCI_CDP_URL) can drive it. Returns the CDP URL to point the scraper at.
    """
    from playwright.sync_api import sync_playwright

    rut = rut or os.environ.get("LIDER_BCI_RUT")
    password = password or os.environ.get("LIDER_BCI_PASSWORD")
    port = _cdp_port()
    cdp_url = f"http://localhost:{port}"
    # A Chrome already on the port may be using the profile: never delete it
    # under a running browser (the account check below still applies).
    if not real_chrome.port_in_use(port):
        _prepare_profile(rut)
    proc = _launch_real_chrome(port, LOGIN_URL)
    print(
        "\nA Chrome window opened and the login is being autofilled. If Cloudflare "
        "shows a 'Verifique que es un ser humano' check, tick it (I won't); the "
        f"sign-in then submits automatically. Waiting up to {timeout_s // 60} min. "
        f"Leave this Chrome running so scraping can use it (LIDER_BCI_CDP_URL={cdp_url}).",
        flush=True,
    )

    deadline = time.monotonic() + timeout_s
    with sync_playwright() as playwright:
        try:
            browser = real_chrome.connect_over_cdp(
                playwright, cdp_url, deadline=deadline, process=proc
            )
        except real_chrome.ChromeExitedError as exc:
            raise BciLiderWebError(f"{exc} {_CHROME_EXITED_HINT}") from exc
        except real_chrome.RealChromeError as exc:
            raise BciLiderWebError(f"Could not reach the Chrome debug port {cdp_url}.") from exc

        login_page = None
        while login_page is None and time.monotonic() < deadline:
            login_page = _find_page_matching(browser, "liderbciserviciosfinancieros")
            if login_page is None:
                time.sleep(1)
        submitted = False
        if login_page is not None and "/private-home" not in login_page.url:
            submitted = _autofill_and_submit(login_page, rut, password, deadline)

        authenticated = _find_authenticated_page(browser, deadline)
        if authenticated is None:
            raise BciLiderSessionError(
                "Sign-in not detected in time. Re-run `make bci-lider-login`."
            )
        if rut:
            _tie_login_profile(
                authenticated,
                rut,
                own_autofill=submitted and authenticated is login_page,
                deadline=deadline,
            )
        # Do NOT close `browser`: dropping the CDP connection leaves Chrome running.

    print(
        f"\nSigned in. Chrome left running on {cdp_url}. "
        f"Point the scraper at it with LIDER_BCI_CDP_URL={cdp_url}."
    )
    return cdp_url


def _tie_login_profile(page, rut: str, *, own_autofill: bool, deadline: float) -> None:
    """Tie the profile to `rut` after `make bci-lider-login`, judged on the tab
    that was found signed in (`page`).

    The tab gets a few seconds to show its account. A match ties it, and so
    does our own autofill of that same tab; a mismatch fails. A tab a human
    signed in that never shows an id is left untied, so the next managed run
    starts from a fresh profile rather than trust it.
    """
    settle = min(deadline, time.monotonic() + _ACCOUNT_SETTLE_S)
    verdict = _account_check(page, rut)
    while verdict == "unknown" and time.monotonic() < settle:
        time.sleep(1)
        verdict = _account_check(page, rut)
    if verdict == "mismatch" and own_autofill:
        logger.error("BciLider: the portal's account id did not match right after sign-in")
        raise BciLiderAccountFormatError(_ACCOUNT_FORMAT_MESSAGE)
    if verdict == "mismatch":
        raise BciLiderSessionError(
            "This Chrome is signed in to another account than LIDER_BCI_RUT. Sign out "
            "of the portal in it, then re-run `make bci-lider-login`."
        )
    if verdict == "match" or own_autofill:
        session_account.write_account(_CHROME_PROFILE, rut)
        return
    logger.warning(
        "BciLider: could not confirm which account this Chrome signed in to; the "
        "profile is not tied to LIDER_BCI_RUT, so a managed run starts from a fresh one"
    )


def _dismiss_popup(page) -> None:
    """Best-effort dismissal of the post-login marketing modal."""
    try:
        _click_first(page, _POPUP_CLOSE_SELECTORS, timeout=4000)
    except Exception:
        pass


def _inner_text(page) -> str:
    """The page's visible text, guarded (body can be null mid-render)."""
    try:
        return page.evaluate("() => (document.body && document.body.innerText) || ''")
    except Exception:
        return ""


def _read_balances(page) -> list[ScrapedProduct]:
    """Open the Saldos page and read the card cupos, polling for the async render.

    An expired session bounces to /login; that raises `BciLiderSignInRequired` so the
    caller can re-log-in (or prompt one) instead of recording an empty scrape.
    """
    page.goto(BALANCES_URL, timeout=LOGIN_TIMEOUT, wait_until="domcontentloaded")
    _dismiss_popup(page)
    deadline = time.monotonic() + RENDER_TIMEOUT_MS / 1000
    while time.monotonic() < deadline:
        if "/login" in page.url:
            raise BciLiderSignInRequired(
                "BciLider not signed in (redirected to /login). "
                f"Run `make bci-lider-login`; {_REUSE_HINT}"
            )
        text = _inner_text(page)
        if card_saldos_from_text(text):  # quiet check while the widget renders
            return card_products_from_text(text)
        page.wait_for_timeout(1000)
    # Final attempt: build once (logs "no card cupos" only if it's genuinely empty).
    return card_products_from_text(_inner_text(page))


# The two period views of the Movimientos page, each a radio inside a <label>
# with its text: "Por facturar" (the default) and "Último periodo facturado".
_UNBILLED_VIEW = "Por facturar"
_BILLED_VIEW = "Último periodo facturado"

# Whether the radio of the <label> holding a view's text is checked (None when
# the text is not inside a label with a radio).
_VIEW_RADIO_CHECKED_JS = """
(el) => {
  const label = el.closest('label');
  const input = label ? label.querySelector('input[type=radio]') : null;
  return input ? Boolean(input.checked) : null;
}
"""


# After the billed view's radio reads checked, how many polls its table gets to
# show a row the "Por facturar" read did not see before the view tags nothing.
_VIEW_RENDER_POLLS = 10
_VIEW_RENDER_POLL_MS = 500


def _movement_key(mov: dict) -> tuple:
    """A row's identity within one read: date, description and amount."""
    return (mov["date"], mov["description"], mov["amount"])


def _table_rerendered(page, read: set[tuple]) -> bool:
    """Whether the table shows a row not among `read` (bounded polls).

    A row already read proves nothing: the click can briefly bring back
    another "Por facturar" pager page, which differs from the last page read
    but is still the unbilled view.
    """
    for _ in range(_VIEW_RENDER_POLLS):
        rows = movements_from_text(_inner_text(page))
        if any(_movement_key(mov) not in read for mov in rows):
            return True
        page.wait_for_timeout(_VIEW_RENDER_POLL_MS)
    return False


def _view_checked(page, view: str) -> bool | None:
    """Whether `view`'s period radio is checked; None when that can't be told."""
    try:
        checked = page.get_by_text(view, exact=False).first.evaluate(
            _VIEW_RADIO_CHECKED_JS, timeout=3000
        )
    except Exception:
        return None
    return checked if isinstance(checked, bool) else None


def _read_movements(page) -> list[dict]:
    """Open the Movimientos page and read the Nacionales charges across the pager.

    Stays on the default "Nacionales" tab (CLP) and reads each pager page, then
    switches to "Último periodo facturado" for the prior cycle. Best-effort: a
    pager/tab that won't click just ends that leg with whatever was collected.

    Each movement's `billed` is the period view it was read from: False in "Por
    facturar", True in "Último periodo facturado", but only when that view's
    radio reads as checked and, for the billed view, once its table shows a row
    the "Por facturar" read did not see (`_table_rerendered`); otherwise
    None, so a view that did not switch, a table that did not re-render, or a
    page whose radios moved never tags a row with the wrong status (the writer
    never turns a billed row back). A row repeated within a read is kept once,
    and a sighting in the billed view marks the kept one billed.
    """
    page.goto(MOVEMENTS_URL, timeout=LOGIN_TIMEOUT, wait_until="domcontentloaded")
    _dismiss_popup(page)

    # Wait for the first page of rows (or the empty-state) to render.
    deadline = time.monotonic() + RENDER_TIMEOUT_MS / 1000
    while time.monotonic() < deadline and not movements_from_text(_inner_text(page)):
        page.wait_for_timeout(1000)

    seen: dict[tuple, dict] = {}
    movements: list[dict] = []

    def collect(billed: bool | None) -> None:
        for mov in movements_from_text(_inner_text(page)):
            key = _movement_key(mov)
            kept = seen.get(key)
            if kept is None:
                mov["billed"] = billed
                seen[key] = mov
                movements.append(mov)
            elif billed:
                kept["billed"] = True

    def read_all_pages(billed: bool | None) -> None:
        collect(billed)
        for page_num in range(2, MAX_MOVEMENT_PAGES + 1):
            before = len(movements)
            try:
                button = page.get_by_text(str(page_num), exact=True).first
                button.wait_for(state="visible", timeout=3000)
                button.click()
            except Exception:
                break
            page.wait_for_timeout(1500)
            collect(billed)
            if len(movements) == before:  # pager didn't advance
                break

    read_all_pages(False if _view_checked(page, _UNBILLED_VIEW) else None)
    unbilled_read = set(seen)
    try:  # the prior billed cycle adds history on the first run
        page.get_by_text(_BILLED_VIEW, exact=False).first.click(timeout=3000)
        page.wait_for_timeout(1500)
        switched = bool(_view_checked(page, _BILLED_VIEW)) and _table_rerendered(
            page, unbilled_read
        )
        if not switched:
            logger.info("BciLider: the billed view did not show; its rows are not tagged")
        read_all_pages(True if switched else None)
    except Exception:
        logger.info("BciLider: no 'Último periodo facturado' view; skipping")

    tagged = sum(1 for mov in movements if mov["billed"] is not None)
    logger.info(
        "BciLider: %d Nacionales movements read (%d with a billing status)",
        len(movements),
        tagged,
    )
    return movements


def _read_card(page, result: BciLiderCardResult, browser=None, rut: str | None = None) -> None:
    """Read balances + movements into `result` from an authenticated tab.

    The balances leg doubles as a final auth check: a session that bounced to
    /login raises BciLiderSessionError (the caller re-logs-in and retries). The
    movements and billing legs are best-effort and degrade to warnings. A tab
    the billing read falls back to must be `rut`'s too (`_live_portal_tab`).
    """
    result.products = _read_balances(page)
    if not result.products:
        result.warnings.append("BciLider: no card balances parsed")
    try:
        result.movements = _read_movements(page)
    except Exception as exc:
        # Raw Playwright text can carry URLs and call logs: the run's warning
        # keeps the type; the traceback goes to the local log.
        log_unexpected(logger, _LOG_NAME, "movements", exc)
        save_failure_snapshot(page, INSTITUTION, "movements")
        result.warnings.append(f"BciLider: movements failed ({safe_exception_summary(exc)})")
    reacquire = (lambda: _live_portal_tab(browser, page, rut)) if browser is not None else None
    _read_billing_into(page, result, reacquire)


def _live_portal_tab(browser, failed=None, rut: str | None = None):
    """A still-open signed-in portal tab on a connected `browser`, or None.

    Only a tab already in the private area qualifies: the portal keeps its
    auth in tab-scoped sessionStorage, so a fresh tab would need a new login,
    and this never submits the clave again. `failed`, the tab whose call just
    lost its target, is skipped even while Playwright still reports it open.
    With a `rut`, only a tab whose account check is "match" qualifies: a
    reused Chrome may hold another account's tab too.
    """
    try:
        if not browser.is_connected():
            return None
        pages = [page for context in browser.contexts for page in context.pages]
    except Exception as exc:
        logger.info("BciLider: could not look for a live portal tab (%s)", type(exc).__name__)
        return None
    for page in pages:
        if page is failed:
            continue
        try:
            url = page.url or ""
            if (
                not page.is_closed()
                and urlparse(url).hostname == PORTAL_HOST
                and "/private-home" in url
                and (not rut or _account_check(page, rut) == "match")
            ):
                return page
        except Exception:
            continue
    return None


def _read_billing_into(page, result: BciLiderCardResult, reacquire=None) -> None:
    """Add the USD rate, the statements and the CLP card's statement metrics."""
    billing = read_billing(page, reacquire)
    result.exchange_rates = billing.exchange_rates
    result.statements = billing.statements
    result.warnings.extend(billing.warnings)
    fields = billing_metrics(billing.current, billing.statements)
    if not fields:
        return
    for index, product in enumerate(result.products):
        if product.currency == "CLP" and isinstance(product.metrics, CreditCardMetrics):
            result.products[index] = product.model_copy(
                update={"metrics": product.metrics.model_copy(update=fields)}
            )


def _login_via_autofill(page, rut: str | None, password: str | None, deadline: float) -> None:
    """Drive the login form on `page` and wait for the private area.

    Autofill clears Cloudflare because this is a genuine Chrome. Raises
    BciLiderSignInRequired if sign-in can't complete (e.g. Cloudflare shows the human
    check with nobody to tick it, or the portal rejects the submitted clave).
    """
    if "/login" not in (page.url or ""):
        page.goto(LOGIN_URL, timeout=LOGIN_TIMEOUT, wait_until="domcontentloaded")
    submitted = _autofill_and_submit(page, rut, password, deadline)
    try:
        while time.monotonic() < deadline:
            if "/private-home" in page.url:
                return
            page.wait_for_timeout(1000)
    except Exception as exc:
        if not submitted:
            raise
        # The tab or Chrome went away after the clave was sent: record that, so
        # no wrapper or retry sends it again this run.
        log_unexpected(logger, _LOG_NAME, "login", exc)
        raise BciLiderSessionError(
            f"BciLider sign-in was cut off after the clave was sent "
            f"({safe_exception_summary(exc)}); it is not sent again this run.",
            submitted=True,
            stage="login",
            location=page_location(page),
        ) from None
    where = page_location(page)
    if submitted:
        # Whatever the portal shows now (the form, an error modal, a lock page), the
        # clave already went out: never let a retry send it again.
        raise BciLiderSignInRequired(
            "BciLider sign-in rejected: run `make bci-lider-login` (the clave may be "
            f"wrong); {_REUSE_HINT}",
            submitted=True,
            stage="login",
            location=where,
        )
    if not _login_form_visible(page):
        # No login form to sign in on (a maintenance or error page, or a portal too
        # slow to render it): a human sign-in would not help.
        raise BciLiderSessionError(
            "BciLider sign-in page did not load: no clave box (the portal may be down "
            "or slow); the next run retries.",
            stage="login",
            location=where,
        )
    missing = _unsent_login_reason(page)
    raise BciLiderSignInRequired(
        "BciLider sign-in didn't complete: run `make bci-lider-login` (Cloudflare may "
        f"need a human to tick the check); {_REUSE_HINT}"
        + (f" Never submitted: {missing}." if missing else ""),
        stage="login",
        location=where,
    )


# Always truthy, so `wait_for_function` returns it at once; Playwright bounds
# that call in its driver, unlike `page.evaluate`.
_LOGIN_STATE_JS = (
    "() => { const el = document.querySelector("
    '\'input[name="cf-turnstile-response"],textarea[name="cf-turnstile-response"]\');'
    " const b = [...document.querySelectorAll('button')]"
    ".find(x => /ingresar/i.test(x.textContent || ''));"
    " return {token: el ? (el.value || '').length > 0 : false,"
    " enabled: b ? !b.disabled : false}; }"
)
_LOGIN_STATE_TIMEOUT_MS = 2000


def _unsent_login_reason(page) -> str | None:
    """What kept a visible login form from being submitted, read without
    touching the page: the Turnstile token or an enabled Ingresar; None when
    it can't be told. Bounded, and never raises."""
    try:
        handle = page.wait_for_function(_LOGIN_STATE_JS, timeout=_LOGIN_STATE_TIMEOUT_MS)
        try:
            state = handle.json_value()
        finally:
            try:
                handle.dispose()
            except Exception:
                pass
    except Exception:
        return None
    if not isinstance(state, dict):
        return None
    if not state.get("token"):
        return "no Cloudflare Turnstile token"
    if not state.get("enabled"):
        return "Ingresar stayed disabled"
    return None


def _login_form_visible(page) -> bool:
    """Whether `page` shows the portal's clave field right now (no waiting)."""
    for selector in _PASSWORD_SELECTORS:
        try:
            if page.locator(selector).first.is_visible():
                return True
        except Exception:
            continue
    return False


def _ensure_logged_in(page, rut: str | None, password: str | None, deadline: float) -> bool:
    """Make `page` an authenticated portal tab, logging in via autofill if needed.
    True when it signed in (autofill with `rut`), False when the tab already was.

    Probes by navigating to the balances route, then *polls* for the SPA route
    guard's verdict: an expired session's redirect to /login fires after Angular
    boots, so a single fixed snapshot would misread a slow bounce as
    "authenticated" and skip the re-login. Stops early once /login appears (then
    re-logs-in) or the balances render (then it's authenticated). A stale tab can
    still show a /private-home URL after the session idle-expired, so the render
    check, not the URL, is what confirms auth.
    """
    try:
        page.goto(BALANCES_URL, timeout=LOGIN_TIMEOUT, wait_until="domcontentloaded")
    except Exception:
        pass
    probe_deadline = min(deadline, time.monotonic() + 8)
    while time.monotonic() < probe_deadline:
        if "/login" in page.url:
            _login_via_autofill(page, rut, password, deadline)
            return True
        if card_saldos_from_text(_inner_text(page)):  # quiet: authenticated + rendering
            return False
        page.wait_for_timeout(500)
    if "/login" in page.url:  # a bounce that landed just after the probe window
        _login_via_autofill(page, rut, password, deadline)
        return True
    return False


def _cdp_label(cdp_url: str) -> str:
    """`cdp_url` as safe to show: a plain http(s)://host:port as is, anything
    else (a ws:// URL with a browser id, a path or query) cut to host:port.
    Userinfo is always dropped; an IPv6 host keeps its brackets."""
    try:
        parts = urlparse(cdp_url)
        port = parts.port
    except ValueError:
        return "(unparseable URL)"
    host = parts.hostname or ""
    if ":" in host:
        host = f"[{host}]"
    plain = not (parts.query or parts.fragment or parts.params)
    if parts.scheme in ("http", "https") and parts.path in ("", "/") and plain:
        return f"{parts.scheme}://{host}:{port}" if port else f"{parts.scheme}://{host}"
    return f"{host}:{port}" if port else host or "(no host)"


def _connect_cdp(
    playwright,
    cdp_url: str,
    deadline: float,
    process: subprocess.Popen | None = None,
):
    """Connect to a Chrome debug port, retrying until it's up or `deadline`.

    Managed mode launches Chrome and connects immediately, so the port needs a few
    seconds to come up; attended mode connects on the first try. Managed mode
    passes the Chrome it launched as `process`, so a Chrome that exits before its
    port opens fails at once instead of waiting out the deadline.
    """
    try:
        return real_chrome.connect_over_cdp(playwright, cdp_url, deadline=deadline, process=process)
    except real_chrome.ChromeExitedError as exc:
        raise BciLiderSessionError(f"{exc} {_CHROME_EXITED_HINT}") from exc
    except real_chrome.RealChromeError as exc:
        raise BciLiderSessionError(
            f"Could not reach the Chrome debug port {_cdp_label(cdp_url)}. In managed mode Chrome "
            "failed to start (a machine with a display is required); in reuse mode start "
            "it with `make bci-lider-login`."
        ) from exc


def _may_snapshot(page, stage: str) -> bool:
    """Whether a failure at `stage` may capture `page`: never at the account
    check, and at login only on the login page, so a tab signed in to another
    account is never captured."""
    if stage == "account":
        return False
    if stage != "login":
        return True
    try:
        return "/login" in urlparse(page.url or "").path
    except Exception:
        return False


def _scrape_over_cdp(
    cdp_url: str,
    rut: str | None,
    password: str | None,
    process: subprocess.Popen | None = None,
    profile: Path | None = None,
) -> BciLiderCardResult:
    """Read the card by driving a Chrome reachable at `cdp_url`; never closes it.

    Reuses an existing tab (an already-signed-in one keeps its tab-scoped
    sessionStorage auth) and ensures it's logged in, re-logging-in via autofill on a
    genuine-Chrome tab when the session has expired: that is what clears Cloudflare.
    The tab must be `rut`'s (`_verify_account`) before anything is read. `profile`
    is the managed profile (None in reuse mode), tied to `rut` once verified.

    A failure saves a snapshot of the tab (screenshot and DOM read only, so the
    user's Chrome is left as it was), except at the account check or off the
    login page at login (`_may_snapshot`): a tab of another account is never
    captured. An unexpected exception is logged once
    and recorded by type only, as a `BciLiderSessionError`.
    """
    from playwright.sync_api import sync_playwright

    result = BciLiderCardResult()
    deadline = time.monotonic() + _LOGIN_WAIT_S
    page = None
    stage = "connect"
    location: str | None = None
    try:
        with sync_playwright() as playwright:
            try:
                browser = _connect_cdp(
                    playwright, cdp_url, min(deadline, time.monotonic() + 30), process=process
                )
                stage = "login"
                # Prefer an already-authenticated tab (keeps its sessionStorage), else
                # any existing tab, else a new one; then ensure it's signed in.
                page = _find_page_matching(browser, "/private-home") or _find_page_matching(
                    browser, "liderbciserviciosfinancieros"
                )
                if page is None:
                    context = browser.contexts[0] if browser.contexts else browser.new_context()
                    page = context.pages[0] if context.pages else context.new_page()
                managed = profile is not None
                signed_in_now = _ensure_logged_in(page, rut, password, deadline)
                stage = "account"
                _confirm_account(
                    page, rut, password, deadline, signed_in_now=signed_in_now, managed=managed
                )
                if managed and rut:
                    session_account.write_account(profile, rut)
                stage = "session"
                try:
                    _read_card(page, result, browser, rut)  # navigates the tab in place
                except BciLiderSessionError:
                    # A late route-guard redirect bounced us to /login mid-read: sign
                    # in and retry once (belt-and-braces with _ensure_logged_in's probe).
                    logger.info("BciLider: session bounced mid-read; re-logging in and retrying")
                    stage = "login"
                    _login_via_autofill(page, rut, password, time.monotonic() + _LOGIN_WAIT_S)
                    stage = "account"
                    _verify_account(page, rut, signed_in_now=True, managed=managed)
                    stage = "session"
                    result = BciLiderCardResult()
                    _read_card(page, result, browser, rut)
            except Exception as exc:
                failed_at = getattr(exc, "stage", None) or stage
                if page is not None:
                    location = page_location(page)
                    if _may_snapshot(page, failed_at):
                        save_failure_snapshot(page, INSTITUTION, failed_at)
                raise
            # Do NOT close the browser here: in reuse mode it's the user's live
            # Chrome; in managed mode _scrape_managed_sync terminates the process.
    except ScraperError as exc:
        if exc.stage is None:
            exc.stage = stage
        if exc.location is None:
            exc.location = location
        raise
    except Exception as exc:
        # Raw Playwright text can carry URLs, the CDP websocket and call logs.
        log_unexpected(logger, _LOG_NAME, stage, exc)
        raise BciLiderSessionError(
            f"BciLider session failed ({safe_exception_summary(exc)})",
            stage=stage,
            location=location,
        ) from None
    return result


def _scrape_managed_sync(rut: str | None, password: str | None) -> BciLiderCardResult:
    """Launch a real Chrome, scrape (logging in via autofill), then close it.

    Fully unattended: no long-running Chrome to keep alive. Chrome must be a
    genuine, headed browser (Cloudflare blocks headless), so this needs a machine
    with a display. The dedicated profile persists across runs, so Cloudflare's
    clearance cookie can carry over and speed up the next sign-in.
    """
    # Fail before opening a Chrome window on a broken deploy.
    if importlib.util.find_spec("playwright") is None:
        raise ImportError("playwright is not installed. Run: make install-py")
    port = _cdp_port()
    # A Chrome already on this port+profile would make our launch forward to it and
    # exit, so we'd scrape (and then fail to close) someone else's Chrome. Refuse
    # instead: the operator can close it or reuse it via LIDER_BCI_CDP_URL.
    if real_chrome.port_in_use(port):
        raise BciLiderSessionError(
            f"Port {port} is already in use. Close the Chrome on it, or set "
            f"LIDER_BCI_CDP_URL=http://localhost:{port} to reuse that Chrome."
        )
    cdp_url = f"http://localhost:{port}"
    # A profile of another account (or from before account markers) is
    # deleted now, unless a Chrome on another port still holds it (its lock).
    _prepare_profile(rut)
    # Prefer an off-screen window (no flash); if that misbehaves, fall back once to a
    # normal visible window, which is the most reliable. `terminate_chrome` waits
    # for exit, so the port is free again before the fallback launch. A clave this
    # run already sent is never resent: that would push toward a lockout.
    # A tab of another account resets the profile (that Chrome has exited by
    # then) and the fallback signs in on a fresh one.
    try:
        return _scrape_managed_once(port, cdp_url, rut, password, offscreen=True)
    except BciLiderAccountFormatError:
        raise
    except BciLiderSessionError as exc:
        if exc.submitted:
            raise
        if isinstance(exc, BciLiderAccountMismatch):
            _reset_profile()
        first_error: Exception = exc
    except Exception as exc:
        first_error = exc
    logger.warning(
        "BciLider: off-screen Chrome scrape failed (%s); retrying with a visible window",
        _safe_reason(first_error),
    )
    try:
        return _scrape_managed_once(port, cdp_url, rut, password, offscreen=False)
    except Exception as exc:
        # The retry dying for another reason (Chrome exited, connect timeout) must not
        # hide that the portal needs a sign-in: keep the run `needs_sign_in`.
        if isinstance(first_error, BciLiderSignInRequired) and not isinstance(exc, SignInRequired):
            logger.warning("BciLider: visible-window retry failed too (%s)", _safe_reason(exc))
            raise first_error from None
        raise


def _safe_reason(exc: BaseException) -> str:
    """An error as safe to log or show: our own message, else its type."""
    return str(exc) if isinstance(exc, ScraperError) else safe_exception_summary(exc)


def _scrape_managed_once(
    port: int,
    cdp_url: str,
    rut: str | None,
    password: str | None,
    offscreen: bool,
) -> BciLiderCardResult:
    """Launch Chrome, scrape, and close it via CDP first so its cookies reach disk."""
    proc = _launch_real_chrome(port, LOGIN_URL, offscreen=offscreen)
    try:
        return _scrape_over_cdp(cdp_url, rut, password, process=proc, profile=_CHROME_PROFILE)
    finally:
        real_chrome.terminate_chrome(proc, cdp_url=cdp_url)


async def scrape_card(
    rut: str | None = None,
    password: str | None = None,
    cdp_url: str | None = None,
) -> BciLiderCardResult:
    """Read the card's balances + movements by driving a real Chrome over CDP.

    Two modes:
      * reuse: when a CDP URL is given (`cdp_url` arg or LIDER_BCI_CDP_URL env), it
        connects to an already-running Chrome and leaves it open (attended, or a
        Chrome you manage separately);
      * managed (default): it launches a headed Chrome, signs in via autofill,
        scrapes, and closes it, so scheduled runs are fully unattended (needs a
        machine with a display; Cloudflare blocks headless).
    Either way the login autofill is the only path past the portal's Cloudflare
    check. Raises `ImportError` if Playwright isn't installed,
    `BciLiderSignInRequired` when sign-in can't complete, and
    `BciLiderSessionError` when Chrome is unreachable. A
    flaky movements leg after a valid session is a warning on the result instead.
    """
    import asyncio

    cdp = cdp_url if cdp_url is not None else os.environ.get(CDP_URL_ENV)
    rut = rut or os.environ.get("LIDER_BCI_RUT")
    password = password or os.environ.get("LIDER_BCI_PASSWORD")
    loop = asyncio.get_event_loop()
    if cdp:
        return await loop.run_in_executor(None, _scrape_over_cdp, cdp, rut, password)
    return await loop.run_in_executor(None, _scrape_managed_sync, rut, password)
