"""Buda.com REST API scraper.

Auth: HMAC-SHA384 signing.
  Signature string: "{METHOD} {path} {base64_body} {nonce}"
  Headers: X-SBTC-APIKEY, X-SBTC-NONCE, X-SBTC-SIGNATURE

Balances cover every wallet, one `crypto` product per currency. Transactions
cover CLP deposits and withdrawals only: `transactions.amount` keeps two
decimals (too few for crypto units) and a crypto movement has no CLP amount
without a price at its date, so crypto value history comes from the balance
snapshots instead (issue #3).
"""

import base64
import hashlib
import hmac
import logging
import os
import time
from collections.abc import AsyncIterator
from datetime import UTC, date, datetime
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from zoneinfo import ZoneInfo

import httpx

from product_model import CryptoMetrics
from scrapers.base import (
    BaseScraper,
    ProductScrapeResult,
    ScrapedProduct,
    ScrapedTransaction,
)
from scrapers.errors import (
    LoginError,
    PayloadError,
    ScraperError,
    UpstreamError,
    log_unexpected,
    safe_exception_summary,
)
from scrapers.retry import send_with_retry

logger = logging.getLogger(__name__)

BUDA_BASE = "https://www.buda.com"
BALANCES_PATH = "/api/v2/balances.json"

# Both legs file under this kind, so a CLP movement lands on the same product
# as the CLP balance (the writer resolves products by kind and currency).
PRODUCT_KIND = "crypto"
TRANSACTION_CURRENCY = "CLP"
PAGE_SIZE = 50
# 1000 movements per direction; past that the rest are left out, with a warning.
MAX_PAGES = 20
# Never moved money ("anulled" is Buda's unverified spelling; "simulated" is an
# unplaced withdrawal quote).
FAILED_STATES = frozenset({"anulled", "annulled", "rejected", "cancelled", "canceled", "simulated"})
# Only "confirmed" has landed; any other state is imported as pending.
SETTLED_STATE = "confirmed"
KNOWN_PENDING_STATES = frozenset({"pending_confirmation", "pending", "retained"})
# Buda stamps movements in UTC; the user's calendar day is Chile's.
LOCAL_TZ = ZoneInfo("America/Santiago")


def _check(resp: httpx.Response, path: str) -> None:
    """Raise a run-safe error for a non-2xx answer. httpx's own error text
    carries the full URL; this names the status and the bare path only."""
    if resp.is_success:
        return
    status = resp.status_code
    location = path.split("?", 1)[0]
    if status in (401, 403):
        raise LoginError(f"Buda rejected the API key (HTTP {status})", location=location)
    raise UpstreamError(f"Buda answered HTTP {status}", location=location)


def _movement_date(created: str) -> date:
    """The Santiago calendar date of a movement's ISO timestamp.

    Converted before taking the date, or an evening movement in UTC lands on
    the next day. A timestamp without an offset is read as UTC; a missing or
    unreadable one falls back to today in Santiago.
    """
    try:
        moment = datetime.fromisoformat(created.replace("Z", "+00:00"))
    except ValueError:
        moment = datetime.now(UTC)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=UTC)
    return moment.astimezone(LOCAL_TZ).date()


def _parse_movement(item: dict, tx_type: str) -> ScrapedTransaction | None:
    """One Buda deposit or withdrawal as a CLP transaction, or None to skip it.

    A movement in any currency other than CLP is skipped with a warning rather
    than truncated to whole units and filed under the CLP product. An amount
    with no currency marker is read as CLP, the currency of the endpoint it
    came from. Annulled or rejected movements are skipped too; any other state
    but "confirmed" is pending, and a movement with no state says nothing.
    """
    direction = tx_type.removesuffix("s")
    item_id = item.get("id")
    if not item_id:
        logger.warning("Buda %s missing id, skipping", direction)
        return None
    state = str(item.get("state") or "").lower()
    if state in FAILED_STATES:
        logger.info("Buda %s %s is %s, skipping", direction, item_id, state)
        return None
    if state and state != SETTLED_STATE and state not in KNOWN_PENDING_STATES:
        logger.info(
            "Buda %s %s has unknown state %s, importing as pending", direction, item_id, state
        )

    amount = item.get("amount")
    if not isinstance(amount, list) or not amount:
        logger.warning("Buda %s %s has no amount, skipping", direction, item_id)
        return None
    currency = str(
        amount[1] if len(amount) > 1 else item.get("currency") or TRANSACTION_CURRENCY
    ).upper()
    if currency != TRANSACTION_CURRENCY:
        logger.warning("Buda %s %s is in %s, not CLP; skipping", direction, item_id, currency)
        return None

    try:
        value = Decimal(str(amount[0]))
    except InvalidOperation:
        value = None
    if value is None or not value.is_finite():
        logger.warning("Buda %s %s has an unreadable amount, skipping", direction, item_id)
        return None
    pesos = abs(int(value.to_integral_value(rounding=ROUND_HALF_UP)))
    if pesos == 0:
        return None
    if tx_type == "withdrawals":
        pesos = -pesos

    tx_date = _movement_date(item.get("created_at") or "")

    return ScrapedTransaction(
        institution="buda",
        product_kind=PRODUCT_KIND,
        currency=TRANSACTION_CURRENCY,
        description=f"Buda {direction} {TRANSACTION_CURRENCY}",
        amount=pesos,
        transaction_date=tx_date,
        external_id=f"buda_{item_id}",
        scheduled_month=date(tx_date.year, tx_date.month, 1),
        is_pending=(state != SETTLED_STATE) if state else None,
    )


class BudaScraper(BaseScraper):
    method = "http_api"
    institution = "buda"

    def __init__(self) -> None:
        self.api_key = os.environ["BUDA_API_KEY"]
        self.api_secret = os.environ["BUDA_API_SECRET"]
        self._last_nonce = 0
        # The transactions leg's non-fatal failures, reported by the products
        # leg (the one that can carry warnings), which runs right after it.
        self._transaction_warnings: list[str] = []

    def _sign(self, request_method: str, path: str, body: str = "") -> dict[str, str]:
        """Generate HMAC-SHA384 auth headers for a request.

        `path` must be the exact path sent to Buda, including the `.json`
        suffix and any query string — otherwise the signature is rejected.
        The body component is omitted entirely for body-less requests.
        """
        # Windows' clock can return the same microsecond twice, and Buda
        # rejects a repeated nonce, so it is forced to grow.
        self._last_nonce = max(time.time_ns() // 1000, self._last_nonce + 1)
        nonce = str(self._last_nonce)
        components = [request_method, path]
        if body:
            components.append(base64.b64encode(body.encode()).decode())
        components.append(nonce)
        msg = " ".join(components)

        signature = hmac.new(
            self.api_secret.encode(),
            msg.encode(),
            hashlib.sha384,
        ).hexdigest()

        return {
            "X-SBTC-APIKEY": self.api_key,
            "X-SBTC-NONCE": nonce,
            "X-SBTC-SIGNATURE": signature,
        }

    async def _get(self, client: httpx.AsyncClient, path: str) -> httpx.Response:
        """Signed GET with bounded retries; each attempt is re-signed, since
        Buda rejects a nonce it has already seen."""
        return await send_with_retry(
            lambda: client.get(f"{BUDA_BASE}{path}", headers=self._sign("GET", path)),
            label=f"Buda GET {path}",
        )

    async def _pages(self, client: httpx.AsyncClient, tx_type: str) -> AsyncIterator[list[dict]]:
        """Yield each page of CLP deposits or withdrawals, in Buda's order.

        Follows `meta.total_pages` when Buda reports it, else stops at the
        first short page. Pages already yielded survive a later page failing.
        """
        currency = TRANSACTION_CURRENCY.lower()
        for page in range(1, MAX_PAGES + 1):
            path = f"/api/v2/currencies/{currency}/{tx_type}.json?per={PAGE_SIZE}&page={page}"
            resp = await send_with_retry(
                lambda p=path: client.get(f"{BUDA_BASE}{p}", headers=self._sign("GET", p)),
                label=f"Buda GET {path}",
            )
            _check(resp, path)
            data = resp.json()
            items = data.get(tx_type) or []
            yield items

            total_pages = (data.get("meta") or {}).get("total_pages")
            if isinstance(total_pages, int):
                if page >= total_pages:
                    return
            elif len(items) < PAGE_SIZE:
                return
        logger.warning(
            "Buda %s: stopped after %d pages; the rest were not fetched",
            tx_type,
            MAX_PAGES,
        )

    async def scrape_transactions(self) -> list[ScrapedTransaction]:
        """Fetch CLP deposits and withdrawals, up to MAX_PAGES pages each."""
        transactions: list[ScrapedTransaction] = []
        self._transaction_warnings = []

        async with httpx.AsyncClient(timeout=30.0) as client:
            for tx_type in ("deposits", "withdrawals"):
                # A failed direction keeps the pages already read and lets the
                # other one run; the run records it as a warning.
                try:
                    async for items in self._pages(client, tx_type):
                        for item in items:
                            txn = _parse_movement(item, tx_type)
                            if txn is not None:
                                transactions.append(txn)
                except ScraperError as e:
                    logger.warning("Buda %s failed: %s", tx_type, e)
                    self._transaction_warnings.append(f"Buda {tx_type} incomplete: {e}")
                except Exception as e:
                    log_unexpected(logger, "Buda", tx_type, e)
                    self._transaction_warnings.append(
                        f"Buda {tx_type} incomplete ({safe_exception_summary(e)})"
                    )

        return transactions

    async def scrape_products(self) -> ProductScrapeResult:
        """Fetch all currency balances as crypto products, plus the warnings
        of the transactions leg that ran before."""
        warnings, self._transaction_warnings = self._transaction_warnings, []
        try:
            products = await self._read_balance_products()
        except ScraperError as e:
            # The run records only the error: the transactions leg's warnings
            # ride on it, after the balances failure and its own location.
            if warnings:
                e.message = "; ".join([str(e), *warnings])
                e.stage = e.location = None
            raise
        return ProductScrapeResult(products, warnings)

    async def _read_balance_products(self) -> list[ScrapedProduct]:
        """The balances as products; every failure is a ScraperError."""
        try:
            return _balance_products(await self._balances())
        except ScraperError:
            raise
        except (ValueError, TypeError, LookupError, AttributeError) as e:
            # The text of these can quote a balance: only the type goes out.
            log_unexpected(logger, "Buda", "balances", e)
            raise PayloadError(
                f"Buda balances unreadable ({safe_exception_summary(e)})",
                location=BALANCES_PATH,
            ) from None
        except Exception as e:
            log_unexpected(logger, "Buda", "balances", e)
            raise UpstreamError(
                f"Buda balances failed ({safe_exception_summary(e)})", location=BALANCES_PATH
            ) from None

    async def _balances(self) -> list[dict]:
        """Every wallet's balance entry, as Buda lists them."""
        async with httpx.AsyncClient(timeout=30.0) as client:
            resp = await self._get(client, BALANCES_PATH)
            _check(resp, BALANCES_PATH)
            return resp.json().get("balances", [])


def _balance_products(balances: list[dict]) -> list[ScrapedProduct]:
    """One crypto product per currency with a positive balance."""
    products: list[ScrapedProduct] = []
    for bal in balances:
        currency_id = bal.get("id", "")
        available = bal.get("available_amount", ["0"])
        # Keep fractional amounts: 0.5 BTC must not truncate to 0.
        amount = float(available[0])

        if amount > 0:
            logger.info("Buda balance %s: %s", currency_id, f"{amount:,}")
            products.append(
                ScrapedProduct(
                    institution="buda",
                    kind=PRODUCT_KIND,
                    # One product per currency (BTC, CLP, ...)
                    currency=currency_id.upper() or "CLP",
                    metrics=CryptoMetrics(units=amount),
                )
            )
    return products
