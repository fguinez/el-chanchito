"""Banco de Chile scraper: one Playwright session for balances and movements.

Since issue #57 this scraper owns both legs. Transactions used to come from
`fintself`, which parses the rendered movements table and therefore never sees
an operation id, so every `external_id` was a hash of date + description +
amount + account: colliding movements were silently dropped (#55) and a
reworded or re-sectioned one was imported twice (#56). We now read the
movements ourselves (`backends/banchile_movements.py`) and key them on the
bank's own ids, which also removes the second heavy login per run (#28): the
transactions leg opens the session, reads products *and* movements, and the
products leg serves its half from that cache.

Since issue #79 every movement carries its currency, so the USD card
movements land on their own product, and since issue #82 so do the USD
checking ones (their row shape is pending live verification). Before that, the
USD charges in the card's unbilled list were stored on the CLP card with their
USD figure read as pesos; `superseded_transactions` names those rows so the run
removes them once their USD replacements are written.

The same session also reads the rate the bank bills that USD debt at
(`backends/banchile_fx.py`), which the products leg hands on as
`ProductScrapeResult.exchange_rates` for `run_scraper` to store.

Card billing (V044): every card movement says whether it is billed, from the
leg it came from, and a billed one carries the closing date of the statement
it was read from. The newest statement's `resumen` of each currency fills that
card's statement metrics and its statement and due days
(`with_statements`).
"""

import hashlib
import logging
import os
import re
from datetime import date, datetime
from zoneinfo import ZoneInfo

from product_model import BillingStatus, CreditCardAttributes, CreditCardMetrics
from scrapers.backends.banchile_movements import (
    CLP_CARD_SURFACES,
    BanChileMovement,
    BanChileSessionResult,
    BanChileStatement,
    fetch_session,
)
from scrapers.backends.banchile_web import (
    _SURFACE_ATTEMPTS,
    TIMEZONE_ID,
    LoginCooldownError,
    fetch_balances,
)
from scrapers.base import (
    BaseScraper,
    ProductScrapeResult,
    ScrapedProduct,
    ScrapedTransaction,
    SupersededTransaction,
    VanishedWindow,
)
from scrapers.errors import ScraperError, log_unexpected, safe_exception_summary

logger = logging.getLogger(__name__)

# Ships with the currency routing of issue #79 (USD rows need its cents), so a
# CLP-card row created after it was applied was written by the fixed code.
_CURRENCY_ROUTING_MIGRATION = "V023__transactions_amount_numeric.sql"

# The unbilled card surface (both currencies' rows come in one list) and each
# currency's statement surface: a vanished-row window needs both loaded.
_UNBILLED_SURFACE = "tarjeta no facturados"
_BILLED_SURFACES = {"CLP": "tarjeta facturados", "USD": "tarjeta facturados USD"}

# An operation id is opaque, so it is normalised rather than interpreted: a
# cosmetic change (padding, a separator, lower case) must not re-key a movement,
# but the id stays readable in the DB instead of being hashed away.
_ID_NOISE_RE = re.compile(r"[^0-9A-Z]")


def _normalized_id(raw: str | None) -> str | None:
    """An opaque bank id, uppercased with punctuation and spacing dropped.

    None when nothing is left, so a blank id can never become a key that every
    idless movement would share.
    """
    if not raw:
        return None
    normalized = _ID_NOISE_RE.sub("", raw.strip().upper())
    return normalized or None


def external_id_for(movement: BanChileMovement) -> str:
    """The `external_id` of one BanChile movement.

    Three forms, each greppable by its prefix, and none of them derived from the
    description or the movement's position within a scrape (a billed national
    row outside `seccionOperaciones` is the one key that names its section):

    ``bch_op_<TRANSACCIONID>``
        A checking movement the bank gave an operation id for: the "ID
        Transacción" of the UI's "+" expander, read inline from `detalleGlosa`
        or from the `cartola/detalle-glosa` response. Normalised (uppercased,
        punctuation dropped) so a cosmetic drift cannot re-key it, but kept
        readable: an opaque-but-legible id is far easier to debug than a hash.
        The observed shapes are all opaque and treated strictly as strings: an
        11-digit number, ``TEF_IPE…``, ``TEFMBCO…``, a letter plus digits, and a
        ``WORD_X`` plus digits form.

    ``bch_ref_<NUMREFERENCIA>``
        A billed card row's `numReferencia` ("DDMM NNNNNNNN"), unique across a
        statement's `seccionOperaciones` and byte-identical across two separate
        logins. An all-zero suffix means the bank has no reference for that row
        (observed on a payment) and is treated as absent by `billed_reference`,
        never as a value.

    ``bch_ref_<NUMREFERENCIA>_<TAG>``
        A billed national row from any other section, which may repeat the
        reference of the purchase it applies to (a stamp tax does), qualified
        by its `reference_tag`: the section's tag ("CARGOSIMPUESTOSABONOS"),
        plus "_N" for the Nth row of one section with that reference. The
        normalised reference holds no "_", so the first "_" after the prefix
        always starts the tag. Rows stored under the bare reference before the
        tag existed are adopted onto the tagged key by `db/writer.py`.

    ``bch_fp_<md5(fingerprint)[:16]>``
        The description-free fallback for everything else, hashing the leg's
        identity fields (`BanChileMovement.fingerprint`):

        * checking without an operation id, a small minority of the observed
          window (a transient 503, and movements whose inline glosa carried no
          id line): the bank's composite `id` plus `saldo`. Both are
          byte-stable across logins; the composite `id` alone is not unique
          (same-second batch credits collide) and `saldo` is a true running
          ledger balance, so together they are. Such a movement is *adopted*
          onto its ``bch_op_`` key by `db/writer.py` the first time the bank
          answers with one, instead of being imported a second time.
        * card, unbilled: posting date, authorisation date and time, amount,
          card last four and the Transbank merchant code. This leg has no id of
          any kind and its detail endpoint is unimplemented, so a charge re-keys
          itself when it is billed; the writer's adoption path is what closes
          issue #56, since the two card legs share no identity field and no
          mapping rule can bridge them.
        * card, billed without a usable reference: date, amount, card and the
          statement date; on the USD leg also the raw `numeroDocumento` and the
          statement section, since a payment and a credit can share the rest.

    USD movements (issue #79) use the same three forms. A USD billed purchase
    is ``bch_ref_`` + its `numeroDocumento` ("DDMM" + 23 digits), and a USD
    fingerprint is hashed with the currency in front (``USD|...``) and its
    amount as a quantized Decimal, so a USD and a CLP movement can never share
    a key even if routing ever changed. CLP keys are byte-identical to what
    they were before the currency existed.

    USD checking movements (issue #82) follow the checking rules: ``bch_op_``
    when the bank gives an operation id, else a ``USD|``-prefixed fingerprint
    of the composite `id` plus `saldo` (as a quantized Decimal). An operation
    id is not namespaced by currency: should the bank ever reuse one across
    the CLP and USD accounts, the two rows still land on different products,
    and `external_id` is only unique per product (and adopted per product).
    """
    operation_id = _normalized_id(movement.operation_id)
    if operation_id is not None:
        prefix = "bch_ref_" if movement.source == "card_billed" else "bch_op_"
        if movement.reference_tag:
            return f"{prefix}{operation_id}_{movement.reference_tag}"
        return f"{prefix}{operation_id}"
    parts = movement.fingerprint
    if movement.currency != "CLP":
        parts = (movement.currency, *parts)
    return _fingerprint_id(parts)


def legacy_external_id_for(movement: BanChileMovement) -> str | None:
    """The key the CLP-only code stored a USD card movement under, if known.

    Only the unbilled leg was ever read before issue #79, and its key needs
    nothing but the raw row, so it is reproduced exactly; None otherwise.
    """
    if not movement.legacy_fingerprint:
        return None
    return _fingerprint_id(movement.legacy_fingerprint)


def _fingerprint_id(parts: tuple[str, ...]) -> str:
    raw = "|".join(parts)
    return f"bch_fp_{hashlib.md5(raw.encode()).hexdigest()[:16]}"


def billing_of(movement: BanChileMovement) -> tuple[BillingStatus | None, date | None]:
    """A movement's (billing_status, statement_date), from the leg it came from.

    The unbilled card leg is "unbilled"; the billed one is "billed" with its
    statement's ISO `fechaFacturacion` as the statement date (None when blank
    or malformed). A later installment ("03/12") is billed with no date: an
    earlier statement billed it first. Checking movements have no billing
    cycle, and a statement row whose statement could not be confirmed
    (`billing_unknown`) reports nothing: (None, None).
    """
    if movement.billing_unknown:
        return None, None
    if movement.source == "card_unbilled":
        return "unbilled", None
    if movement.source != "card_billed":
        return None, None
    if movement.later_installment:
        return "billed", None
    try:
        return "billed", date.fromisoformat(movement.statement_date)
    except ValueError:
        return "billed", None


def with_statements(
    products: list[ScrapedProduct], statements: list[BanChileStatement]
) -> list[ScrapedProduct]:
    """The card products with their currency's newest statement folded in.

    Each statement fills its card's `CreditCardMetrics` statement fields and
    sets `statement_day` / `due_day` from its closing and due dates. A
    statement is only folded when exactly one credit card of its currency was
    read; otherwise it is dropped (logged), since its figures could land on the
    wrong card. Products are returned in their order, unchanged when no
    statement applies.
    """
    if not statements:
        return products
    cards: dict[str, list[int]] = {}
    for index, product in enumerate(products):
        if product.kind == "credit_card":
            cards.setdefault(product.currency, []).append(index)
    result = list(products)
    for statement in statements:
        indexes = cards.get(statement.currency, [])
        if len(indexes) != 1:
            logger.info(
                "BanChile: %s statement summary not applied (%d %s cards read)",
                statement.currency,
                len(indexes),
                statement.currency,
            )
            continue
        index = indexes[0]
        product = result[index]
        if product.metrics is None:
            continue
        metrics = product.metrics.model_dump()
        attributes = product.attributes.model_dump() if product.attributes else {}
        due = statement.payment_due_date
        result[index] = product.model_copy(
            update={
                "metrics": CreditCardMetrics.model_validate(
                    {
                        **metrics,
                        "statement_date": statement.statement_date,
                        "next_statement_date": statement.next_statement_date,
                        "payment_due_date": due,
                        "billed_amount": statement.billed_amount,
                        "minimum_payment": statement.minimum_payment,
                        "previous_balance": statement.previous_balance,
                        "payments": statement.payments,
                        "transferred_to_local_currency": (statement.transferred_to_local_currency),
                    }
                ),
                "attributes": CreditCardAttributes.model_validate(
                    {
                        **attributes,
                        "statement_day": statement.statement_date.day,
                        "due_day": due.day if due is not None else None,
                    }
                ),
            }
        )
    return result


class BanChileScraper(BaseScraper):
    method = "web"
    institution = "banchile"

    def __init__(self) -> None:
        self.rut = os.environ["BANCHILE_RUT"]
        self.password = os.environ["BANCHILE_PASSWORD"]
        # One session feeds both legs (issue #28). `run_scraper` calls
        # transactions first: that call opens the session and stashes the
        # products half here for `scrape_products` to serve.
        self._session: BanChileSessionResult | None = None
        # The cooldown refusal the transactions leg got, if any: the products
        # leg raises it again rather than try a fallback login it would refuse.
        self._refused: LoginCooldownError | None = None
        self._superseded: list[SupersededTransaction] = []
        self._vanished: list[VanishedWindow] = []

    def _movement_to_transaction(self, movement: BanChileMovement) -> ScrapedTransaction:
        """Convert a backend movement into our ScrapedTransaction.

        `external_id` is `external_id_for`'s (see it for the whole scheme).

        `transaction_date` is when the movement HAPPENED and `accounting_date`
        is when the bank posted it, NULL where the leg reports no posting date
        (both card legs). `scheduled_month` keeps the pre-#57 convention, the
        first of the movement's own month, and so now follows the occurrence
        date. Neither date is part of any key, and neither is the billing
        status (`billing_of`).
        """
        tx_date = movement.transaction_date
        billing_status, statement_date = billing_of(movement)
        return ScrapedTransaction(
            institution=self.institution,
            product_kind=movement.product_kind,
            description=movement.description,
            amount=movement.amount,
            currency=movement.currency,
            transaction_date=tx_date,
            accounting_date=movement.accounting_date,
            external_id=external_id_for(movement),
            scheduled_month=date(tx_date.year, tx_date.month, 1),
            location=movement.location,
            billing_status=billing_status,
            statement_date=statement_date,
            merchant_category_code=movement.merchant_category_code,
            is_pending=movement.is_pending,
            original_amount=movement.original_amount,
            original_currency=movement.original_currency,
        )

    def _superseded_for(
        self, movements: list[BanChileMovement], failed_surfaces: tuple[str, ...]
    ) -> list[SupersededTransaction]:
        """The CLP-card rows the CLP-only code stored for this scrape's USD charges.

        One per USD card movement: by its exact legacy key when that is
        reproducible (an unbilled row, or a billed one that replaced it in this
        scrape), else by date and legacy amount alone. The second form is only
        offered for a USD statement row whose statement the national leg also
        read in this scrape, and only when both CLP card legs loaded: then every
        genuine CLP card row of that period (and of any later one it could have
        posted into) is in this scrape and protected by its key. The two legs
        pick their statements independently, so a USD statement older than
        every national one read gets no loose match. A national statement is
        known as read by the rows it returned, so one with no rows offers none
        either; that only ever leaves a leftover in place. Either form only
        reaches rows stored before the fixed code shipped, so the cleanup
        cannot outlive the leftovers it exists for.
        """
        loose_statements: set[str] = set()
        if not set(CLP_CARD_SURFACES) & set(failed_surfaces):
            loose_statements = {
                movement.statement_date
                for movement in movements
                if movement.source == "card_billed"
                and movement.currency == "CLP"
                and movement.statement_date
            }
        superseded = []
        for movement in movements:
            if (
                movement.product_kind != "credit_card"
                or movement.currency == "CLP"
                or movement.legacy_amount is None
            ):
                continue
            external_id = legacy_external_id_for(movement)
            if external_id is None and movement.statement_date not in loose_statements:
                continue
            superseded.append(
                SupersededTransaction(
                    institution=self.institution,
                    product_kind="credit_card",
                    currency="CLP",
                    transaction_date=movement.transaction_date,
                    amount=movement.legacy_amount,
                    replacement_external_id=external_id_for(movement),
                    created_before_migration=_CURRENCY_ROUTING_MIGRATION,
                    external_id=external_id,
                    external_id_prefix="bch_fp_",
                )
            )
        return superseded

    def superseded_transactions(self) -> list[SupersededTransaction]:
        """See `_superseded_for`; computed by the last `scrape_transactions`."""
        return list(self._superseded)

    def _vanished_for(
        self,
        movements: list[BanChileMovement],
        failed_surfaces: tuple[str, ...],
        statements: list[BanChileStatement],
        today: date | None = None,
    ) -> list[VanishedWindow]:
        """The card history windows this scrape listed in full, per currency.

        The unbilled card leg has no bank id: a pending charge is keyed by its
        fingerprint, so one the bank re-dates, re-describes or moves to the
        other currency comes back under a new key, and a stale authorization
        simply stops being listed, while the stored row stays forever. These
        windows let the writer soft-delete such rows.

        A currency gets windows only when the unbilled surface and its own
        statement surface both loaded, the unbilled list was not empty (an
        empty reading cannot be told from a portal that answered nothing, and
        would clear the whole cycle), every statement it read confirmed its
        closing date (no `billing_unknown` rows, and every statement it
        requested answered with a usable summary), and its newest statement's
        summary was read and is known to be current: once `today` (Chile's day)
        reaches the next closing date that summary prints, a newer statement
        exists that this scrape did not read, and the charges it billed may
        already have left the unbilled list. A summary that prints no next closing date
        cannot be checked, so it offers nothing. Then:

        * after the newest statement's closing date, the unbilled list is the
          whole story: every unbilled or never-reported row not in this scrape
          is gone (`include_unreported`; a billed row is never dated past the
          statement that billed it);
        * after the oldest statement read, up to the newest, every charge was
          either billed (and adopted onto its billed row by the writer) or is
          still listed as unbilled: a row still `unbilled` there and not in
          this scrape is an authorization that never posted. Rows with no
          status are left alone in that stretch, since older billed history
          may carry none.
        """
        if _UNBILLED_SURFACE in failed_surfaces:
            return []
        if not any(m.source == "card_unbilled" for m in movements):
            return []
        today = today or datetime.now(ZoneInfo(TIMEZONE_ID)).date()
        windows = []
        for currency, surface in _BILLED_SURFACES.items():
            if surface in failed_surfaces:
                continue
            billed = [m for m in movements if m.source == "card_billed" and m.currency == currency]
            if any(m.billing_unknown for m in billed):
                continue
            statement = next((s for s in statements if s.currency == currency), None)
            if (
                statement is None
                or not statement.leg_complete
                or statement.next_statement_date is None
                or today >= statement.next_statement_date
            ):
                continue
            newest = statement.statement_date
            read_dates = sorted(
                {statement_date for m in billed if (statement_date := billing_of(m)[1]) is not None}
            )
            windows.append(self._vanished_window(currency, newest, include_unreported=True))
            older = [d for d in read_dates if d < newest]
            if older:
                windows.append(self._vanished_window(currency, older[0]))
        return windows

    def _vanished_window(
        self, currency: str, after: date, include_unreported: bool = False
    ) -> VanishedWindow:
        return VanishedWindow(
            institution=self.institution,
            product_kind="credit_card",
            currency=currency,
            external_id_prefix="bch_fp_",
            after=after,
            include_unreported=include_unreported,
        )

    def vanished_windows(self) -> list[VanishedWindow]:
        """See `_vanished_for`; computed by the last `scrape_transactions`."""
        return list(self._vanished)

    async def scrape_transactions(self) -> list[ScrapedTransaction]:
        """Open the shared session and convert its movements.

        A crash here is raised so the run is recorded as `error`, and the cache
        is left empty on purpose: the products leg then opens its own
        balance-only session rather than inheriting this failure, which keeps
        the two legs independent the way `run_scraper` expects. A login the
        cooldown refused (`LoginCooldownError`, a `RunSkipped`) is the
        exception: it is kept for the products leg, whose fallback would need
        the same refused login.
        """
        self._session = None
        self._refused = None
        self._superseded = []
        self._vanished = []
        try:
            session = await fetch_session(self.rut, self.password)
        except LoginCooldownError as e:
            logger.warning("BanChile scrape skipped: %s", e)
            self._refused = e
            raise
        self._session = session

        transactions: list[ScrapedTransaction] = []
        converted: list[BanChileMovement] = []
        for movement in session.movements:
            try:
                transactions.append(self._movement_to_transaction(movement))
                converted.append(movement)
            except Exception:
                logger.exception("Failed to convert a %s movement", movement.source)

        # Only movements that will be written can replace a stored row.
        self._superseded = self._superseded_for(converted, session.failed_surfaces)
        # A movement that failed to convert is not written, so its stored row
        # would look vanished: no window at all then.
        if len(converted) == len(session.movements):
            self._vanished = self._vanished_for(
                converted, session.failed_surfaces, session.statements
            )

        checking = sum(1 for t in transactions if t.product_kind == "checking")
        usd = sum(1 for t in transactions if t.currency == "USD")
        logger.info(
            "BanChile: %d checking, %d credit card transactions (%d in USD)",
            checking,
            len(transactions) - checking,
            usd,
        )
        return transactions

    async def scrape_products(self) -> ProductScrapeResult:
        """Serve the products the shared session already read.

        Since #57 the session is opened by the transactions leg, so the common
        path costs no extra login. If that leg never ran or crashed, this falls
        back to a balance-only session (`banchile_web.fetch_balances`), so a
        movements failure can't cost the balances the dashboard shows.

        Either way a failure here is a warning, not a raise: a flaky login must
        not fail the whole run or lose transactions already imported. A login
        the cooldown refused is raised instead (`LoginCooldownError`, a
        `RunSkipped`), so a run it stopped is `skipped`; when the transactions
        leg was refused, its refusal is raised again with no second attempt,
        and `run_outcome` keeps the shared message once. Surfaces
        that stayed empty after all their retries (product *and* movement ones,
        since one session read both) become warnings too, so the run records
        `partial` coverage instead of silently losing figures.

        The USD card's exchange rate and the cards' statement figures
        (`with_statements`) come from the shared session only. The
        balance-only fallback skips both: that path runs only after the
        transactions leg already failed the run, and a rate or a statement
        missed for a day just shows as stale (or without its statement) on the
        dashboard.
        """
        session, self._session = self._session, None
        refused, self._refused = self._refused, None
        if refused is not None:
            raise refused
        if session is None:
            try:
                result = await fetch_balances(self.rut, self.password)
            except LoginCooldownError as e:
                logger.warning("BanChile balance scrape skipped: %s", e)
                raise
            except Exception as e:
                # A ScraperError's text is safe for the run record and the
                # backend already logged any traceback; anything else is
                # reduced to its type.
                if isinstance(e, ScraperError):
                    reason = str(e)
                    logger.warning("BanChile balance scrape failed: %s", reason)
                else:
                    reason = safe_exception_summary(e)
                    log_unexpected(logger, "BanChile", "the balance-only session", e)
                return ProductScrapeResult([], [f"BanChile: product scrape crashed: {reason}"])
            products, failed = result.products, result.failed_surfaces
            rates = []
        else:
            products = with_statements(session.products, session.statements)
            failed = session.failed_surfaces
            rates = list(session.exchange_rates)
        warnings = [
            f"BanChile: {surface} surface failed after {_SURFACE_ATTEMPTS} attempts"
            for surface in failed
        ]
        return ProductScrapeResult(products, warnings, rates)
