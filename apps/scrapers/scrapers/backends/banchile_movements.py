"""Banco de Chile movements: the checking cartola plus the card's two legs.

Issue #57. BanChile transactions used to come from `fintself`, which parses the
rendered movements table and therefore never sees an operation id, so every
`external_id` was a hash of date + description + amount + account and every
failure mode of that hash was a data-integrity bug (#55, #56). Four read-only
live sessions established where the bank's own ids actually live, and none of
them is in the movements list itself:

  * checking (`movimientos/getCartola`): each movement carries a composite `id`
    the bank builds from producto + cuenta + fecha + monto + tipo. It is stable
    across logins but NOT unique (batch credits posted in the same second for
    the same amount collide), and an opaque `infoDataGlosaAdicional` token that
    is session-scoped (zero overlap between two logins), so neither can be an
    identity on its own. The operation id (the UI's "ID Transacción", behind the
    "+" expander) is either inline in `detalleGlosa` as an "Id transaccion: ..."
    line, or one extra POST away (`movimientos/cartola/detalle-glosa` ->
    `transaccionId`). Over the observed window it covered all but a small
    minority of movements, every value was distinct, the values were identical
    across two separate logins, and every same-second collision resolved into
    distinct ids.
  * card, unbilled (`tarjeta-credito-digital/movimientos-no-facturados`): no id
    at all, and its `detalle-glosa` sibling answered 501 "Glosa aun no
    implementada" for every row tried, so there is nothing deeper to fetch. A
    description-free fingerprint is all this leg offers.
  * card, billed (`tarjetas/estadocuenta/nacional/resumen-por-fecha`): every row
    carries `numReferencia` ("DDMM NNNNNNNN"), unique across a statement's real
    rows and byte-identical across two logins. Rows flagged
    `totales: true` are summary lines and are dropped before anything else, and
    an all-zero 8-digit suffix means "no reference", not a value.

Issue #79 added the USD side of the same products. The card is one card with
two currencies: the unbilled list mixes both, and `origenTransaccion == "INT"`
is the only reliable mark of a row billed in USD (`codigoMonedaOrigen` and
`montoMonedaOrigen` describe the merchant's currency and report 840 even for a
CLP figure). The USD statement is a sibling endpoint
(`estadocuenta/internacional/resumen-por-fecha`) with its own row shape, read
by the same capture-and-replay strategy as the national one. Every USD amount
is a Decimal with exact cents and every movement carries its `currency`, which
is what routes it to the USD product.

Issue #82 added the USD checking cartola: the same `getCartola` behind the
same dialog with USD picked, read as its own surface ("movimientos USD") so a
failure there never costs the CLP cartola. A customer with no USD account (no
"(USD)" option in the currency list) reads as an empty list, not a failure; a
USD option with no "(USD)" radio behind it is a failure. Every dialog step
logs which one failed and why. The USD row shape is pending live
verification: the one account observed had no movements, so it is parsed
with the CLP rules plus a defensive amount parser.

Why this is its own module: `banchile_web.py` is 1.6k lines about *balances* and
its docstring is a map of that surface. Movements are a different read, with
their own payload shapes and their own hazards, sharing only the session. So
this module owns the movements surfaces and reuses banchile_web's primitives
(browser launch, login, popup dismissal, portal fencing, the bounded-retry
budgets, the amount/date parsers) instead of re-implementing them. The shared
session entry point (`fetch_session`, which folds in issue #28's "one login per
run") lives here too, because it depends on both modules.

Same discipline as banchile_web: the Playwright code only navigates, fires the
calls and hands *raw payloads* to the pure helpers below, which are unit-tested
with synthetic dicts and never touch a browser. Every surface goes through
banchile_web's bounded-retry machinery and stays non-fatal, so one flaky surface
cannot cost the others.

Two deliberate limitations, both grounded in what the live sessions did and did
not establish:

  * We consume the SPA's *own* responses rather than composing requests, because
    the card endpoints take a card descriptor (`idTarjeta`, `codigoProducto`,
    `mascara`, `nombreTitular`, ...) whose derivation was never observed. The
    only calls we compose are ones whose body is fully known: the per-movement
    `detalle-glosa` (built from the movement itself) and the billed statement
    replay (the SPA's own captured body with just `fechaFacturacion` swapped).
  * `getCartola` paging is therefore NOT implemented: its request body was never
    observed, so a second page cannot be composed, and no "ver más" control was
    observed either. `pagina[0].masPaginas` is logged as a warning when it is
    set, so a truncated window is visible in the logs instead of silent. The
    window the portal returns by default covers far more than the daily cadence
    the scraper runs at.
"""

import asyncio
import datetime
import logging
import math
import os
import re
import time
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from typing import Literal

from scrapers.backends.banchile_fx import read_exchange_rate_surface
from scrapers.backends.banchile_web import (
    _CARD_LINK_SELECTORS,
    _CARD_LINK_TIMEOUTS_MS,
    _PORTAL_HOST,
    _PRODUCT_ROWS,
    _RENDER_TIMEOUTS_MS,
    _authenticated_session,
    _body_text,
    _browser,
    _budget,
    _click_first,
    _deadline_passed,
    _dismiss_popup,
    _ensure_on_portal,
    _evaluate_bounded,
    _on_portal,
    _parse_date_ddmmyyyy,
    _press_escape,
    _read_all_surfaces,
    _read_deadline,
    _read_surface_with_retries,
    _recover_to_home,
    _refuse_a_certain_login,
    _route_to,
    _skip_surfaces,
    parse_clp,
)
from scrapers.backends.iso_currency import currency_from_numeric
from scrapers.base import ScrapedExchangeRate, ScrapedProduct, TransactionLocation
from scrapers.errors import log_unexpected, safe_location

logger = logging.getLogger(__name__)

_INSTITUTION = "BanChile"


# --- What a movements read yields ---------------------------------------------


@dataclass(frozen=True)
class BanChileMovement:
    """One movement, normalised out of a raw payload row.

    `operation_id` is the bank's own id when this leg has one (`transaccionId`
    for checking, `numReferencia` for a billed card row) and None otherwise;
    `fingerprint` is the leg's description-free identity fields, in a fixed
    order, for the movements the bank gives no id for. The `external_id` scheme
    built on top of the two lives in `institutions/banchile.py`, which owns the
    key format; this module only decides *which* fields are identity.

    `transaction_date` is when the movement HAPPENED and `accounting_date` is
    when the bank posted it, which for this portal are different dates for most
    of the observed window. The occurrence date is the one transactions are
    dated by (it is what the column means, and what every chart is built on);
    the posting date rides along as recorded data. When only the posting date is
    known, both carry it: a movement is never dated by a value invented from
    nothing. `accounting_date` is NULL where the leg reports no posting date.

    Neither date is identity. Neither may enter an `external_id`, a fingerprint
    or `dedupe_movements`: dates are exactly what the pre-#57 scheme keyed on,
    and re-keying on one again would restart the bug this module exists to end.

    `source` names the leg; on a card movement it is also the billing status
    (`card_unbilled` / `card_billed`, see `institutions/banchile.py`). It is
    deliberately NOT part of any key: a charge crossing from the unbilled to
    the billed leg must not re-key itself, which is exactly the bug issue #56
    tracks.

    `currency` routes the movement to its product ("CLP" or "USD"); `amount` is
    a Decimal, whole for CLP and with exact cents for USD. `legacy_fingerprint`
    and `legacy_amount` are set only on USD card movements: what the CLP-only
    code before issue #79 keyed and stored the same row as on the CLP card,
    which is how those misrouted rows are found and removed. Neither is ever
    identity.

    `statement_date` is the ISO `fechaFacturacion` a billed row was read from
    ("" on every other leg): the closing date of the statement that billed it,
    stored with the transaction, and how the cleanup knows which statements a
    scrape covered. It is never identity on its own (the billed fingerprints
    carry their own copy).

    `location` is the merchant's city and country where the card legs report
    them (None elsewhere). Like the dates, it is recorded data and never
    identity.

    `later_installment` is set on a statement row whose `cuotas` counter is
    past the first ("03/12"): an earlier statement billed it first, so it
    reports billed with no statement date (the writer never replaces a stored
    one). Never identity.

    `billing_unknown` marks the rows of a statement whose `resumen` named
    another closing date than the one it was requested for: which statement
    billed them is unknown, so they report no billing status (and their
    `statement_date` is blank). Never identity.

    `original_amount` / `original_currency` are what the merchant charged, in
    its own currency, where the unbilled leg reports it trustworthily
    (`unbilled_original`); None otherwise. Recorded data, never identity.

    `reference_tag` qualifies a billed `operation_id` that is not unique on its
    own: a national statement row outside `seccionOperaciones` (a stamp tax,
    say) carries the `numReferencia` of the purchase it applies to, so the
    reference alone would give both rows one key. It is the section's tag
    (`section_tag`), plus an occurrence suffix when one section repeats a
    reference, and "" on every operations row and on every other leg, whose
    keys are therefore unchanged. It is part of the identity together with
    `operation_id` (see `external_id_for`).

    `merchant_category_code` is the unbilled row's MCC (`rubroComercio`) as
    four digits, None when the row reports 0 or nothing; `is_pending` is set
    on unbilled rows only (None elsewhere): True for an authorization the
    merchant has not settled (`is_pending_authorization`). Neither is identity.
    """

    source: str
    product_kind: str
    description: str
    amount: Decimal
    transaction_date: datetime.date
    accounting_date: datetime.date | None = None
    operation_id: str | None = None
    fingerprint: tuple[str, ...] = ()
    currency: str = "CLP"
    legacy_fingerprint: tuple[str, ...] = ()
    legacy_amount: int | None = None
    statement_date: str = ""
    location: TransactionLocation | None = None
    later_installment: bool = False
    billing_unknown: bool = False
    reference_tag: str = ""
    merchant_category_code: str | None = None
    is_pending: bool | None = None
    original_amount: Decimal | None = None
    original_currency: str | None = None


@dataclass(frozen=True)
class BanChileStatement:
    """The `resumen` of one card statement (estado de cuenta), one currency.

    Dates are the statement's own closing date (`fechaFacturacionActual`, the
    same day as the `fechaFacturacion` it was requested with), the next closing
    date it prints (`fechaProximaFacturacion`) and its payment due date
    (`fechaVencimientoFacturacion`). Amounts are in the statement's currency:
    `montoFacturado` and `pagoMinimo`, whole pesos on the national statement
    and cents on the USD one, whose `pagoMinimo` is null.

    `previous_balance` (`saldoAnteriorFacturado`) is the previous statement's
    billed amount carried over; `payments` (`totalPagos`, which the bank signs
    negative) is the period's payments as a positive amount (its magnitude);
    `transferred_to_local_currency` (`traspasoMonedaNac`, USD statement only)
    is the USD debt moved to the national statement to be paid in pesos.

    `leg_complete` is False when another statement its leg requested did not
    answer, or answered without a usable `resumen` for its own closing date:
    the leg then cannot vouch for every period it meant to read.
    """

    currency: str
    statement_date: datetime.date
    next_statement_date: datetime.date | None = None
    payment_due_date: datetime.date | None = None
    billed_amount: float | None = None
    minimum_payment: float | None = None
    previous_balance: float | None = None
    payments: float | None = None
    transferred_to_local_currency: float | None = None
    leg_complete: bool = True


@dataclass(frozen=True)
class BilledLegRead:
    """What one card statement leg read: its movements and newest statement.

    `statement` is None when no statement the leg read had a usable `resumen`.
    """

    movements: list[BanChileMovement] = field(default_factory=list)
    statement: BanChileStatement | None = None


@dataclass(frozen=True)
class BanChileSessionResult:
    """Everything one BanChile login produced: products, movements, failures.

    `failed_surfaces` merges the product surfaces (banchile_web's dashboard /
    card / línea / depósitos / fondos), banchile_fx's "tipo de cambio" and the
    movement ones, so the scraper can report partial coverage from any part of
    the shared session. `exchange_rates` is the USD card's rate (banchile_fx),
    kept apart from `products`: it is not a product observation, and so are
    `statements`, the newest statement each card statement leg read (at most
    one per currency), which the scraper folds into the card products.
    """

    products: list[ScrapedProduct] = field(default_factory=list)
    movements: list[BanChileMovement] = field(default_factory=list)
    failed_surfaces: tuple[str, ...] = ()
    exchange_rates: list[ScrapedExchangeRate] = field(default_factory=list)
    statements: list[BanChileStatement] = field(default_factory=list)


# --- Pure helpers (unit-tested; no browser) -----------------------------------

# The inline glosa is a list of "Label: value" lines. Only the id line is read;
# every other label observed (Rut/Cuenta/Nombre Origen and Destinatario, Banco,
# Comentario, ...) is personal data we neither need nor want. The SPA also
# renders a `detalleGlosa[0] == "Fija"` shape whose lines are free-form rather
# than label/value: those simply never match, which is the desired outcome.
# The accent on "transacción" drifts between rows, hence the optional "ó".
_GLOSA_ID_RE = re.compile(r"^\s*id\s+transacci[oó]n\s*[:\-]\s*(.+?)\s*$", re.I)

# `fecha` is "YYYYMMDD HH:MM:SS"; only the date half reaches a transaction.
_CARTOLA_FECHA_RE = re.compile(r"^(\d{4})(\d{2})(\d{2})")

# A billed reference is "DDMM NNNNNNNN": four digits of posting day/month, a
# space, then eight digits. An all-zero suffix is the bank's "no reference"
# (observed on a `grupo: "pagos"` row), not a value. The same guard applies to
# an operation id: a placeholder of nothing but zeros would collapse every
# movement carrying it onto one key.
_ALL_ZEROS_RE = re.compile(r"^0+$")
_ID_NOISE_RE = re.compile(r"[^0-9A-Za-z]")


def _text(value) -> str:
    """A payload field as a stripped string; "" for None and non-strings."""
    return value.strip() if isinstance(value, str) else ""


def _number(value) -> float | None:
    """A payload field as a float, or None when it isn't a JSON number."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


_CENTS = Decimal("0.01")


def _usd(value) -> Decimal | None:
    """A JSON number as a USD Decimal quantized to cents (None if it isn't one).

    Built from the float's shortest repr, so 12.34 is Decimal("12.34") and never
    its binary expansion; whole and fractional spellings of one figure come out
    equal and render identically ("12.30").
    """
    number = _number(value)
    if number is None or not math.isfinite(number):
        return None
    return Decimal(repr(number)).quantize(_CENTS, rounding=ROUND_HALF_UP)


def _usd_from_text(value) -> Decimal | None:
    """A USD amount from a JSON number or a formatted string (None if neither).

    For the USD cartola, whose formatting has not been observed on a real row
    yet (issue #82): accepts "1.234,56", "1,234.56", "1234,56", "1234.56",
    "USD 1.234,56" and the CLP-style "1.234". Whichever of "," and "." comes
    last is the decimal separator when both appear; a lone "." is a thousands
    separator only when exactly three digits follow it, as on every figure this
    portal prints. Never rounded to a whole unit: cents are kept, quantized.

    A lone "," is always the decimal separator, the portal's Chilean format
    ("." groups thousands, "," starts the decimals), even with exactly three
    digits after it ("1,234" reads 1.23 after quantizing, never 1234). That
    case is ambiguous in isolation, so it is logged at WARNING while the USD
    row shape is unverified.
    """
    if _number(value) is not None:
        return _usd(value)
    cleaned = re.sub(r"(?i)USD|US\$|\$|\s", "", _text(value))
    if not re.search(r"\d", cleaned):
        return None
    if "," in cleaned and "." in cleaned:
        if cleaned.rfind(",") > cleaned.rfind("."):
            cleaned = cleaned.replace(".", "").replace(",", ".")
        else:
            cleaned = cleaned.replace(",", "")
    elif "," in cleaned:
        if cleaned.count(",") == 1 and len(cleaned.rsplit(",", 1)[-1]) == 3:
            # WARNING until a real USD row confirms the format (issue #82).
            logger.warning(
                "BanChile: a USD amount has three digits after a lone comma; "
                "reading the comma as the decimal separator"
            )
        cleaned = cleaned.replace(",", "." if cleaned.count(",") == 1 else "")
    elif cleaned.count(".") > 1 or ("." in cleaned and len(cleaned.rsplit(".", 1)[-1]) == 3):
        cleaned = cleaned.replace(".", "")
    try:
        amount = Decimal(cleaned)
    except InvalidOperation:
        logger.warning("BanChile: could not parse a USD amount")
        return None
    if not amount.is_finite():
        return None
    return amount.quantize(_CENTS, rounding=ROUND_HALF_UP)


def card_location(city, country) -> TransactionLocation | None:
    """A card row's merchant city and country as a location (None when neither).

    Both are stored as the portal spells them (trimmed, usually upper case),
    the same way descriptions are. A value the model rejects (too long) drops
    the location rather than the movement: it is recorded data, not identity.
    """
    try:
        location = TransactionLocation(city=_text(city), country=_text(country))
    except ValueError:
        logger.warning("BanChile: ignoring a card location the model rejects")
        return None
    return None if location.is_empty() else location


def merge_locations(
    primary: TransactionLocation | None, fallback: TransactionLocation | None
) -> TransactionLocation | None:
    """`primary`'s location with its gaps filled from `fallback`, field by field.

    A field `primary` sets always wins; the coordinates are one value, taken
    as a pair from whichever side has them (`primary` first), never mixed.
    """
    if primary is None or fallback is None:
        return primary if primary is not None else fallback
    has_coordinates = primary.latitude is not None
    source = primary if has_coordinates else fallback
    return TransactionLocation(
        name=primary.name or fallback.name,
        city=primary.city or fallback.city,
        country=primary.country or fallback.country,
        latitude=source.latitude,
        longitude=source.longitude,
    )


def _legacy_clp_amount(bank_signed: float) -> int:
    """What the CLP-only code stored for a card row: its own rounding, verbatim.

    Python's `round` is banker's rounding on the float, so 12.5 gives 12; the
    cleanup of misrouted rows has to reproduce that exactly, never re-derive it.
    """
    return -round(bank_signed)


def _fingerprint_value(value) -> str:
    """Render one identity field for a fingerprint, stably across runs.

    A JSON number that happens to be whole must render the same whether the
    payload spelled it `1234` or `1234.0`, or the same movement would re-key on
    a cosmetic change in the bank's serialisation.
    """
    number = _number(value)
    if number is not None:
        return str(int(number)) if number.is_integer() else repr(number)
    return _text(value)


def _operation_id_or_none(raw) -> str | None:
    """An operation id, unless it is blank or an all-zero placeholder.

    Mirrors `billed_reference`'s guard on the other leg: an id of nothing but
    zeros is the bank saying it has none, and keying on it would merge every
    such movement into one row.
    """
    value = _text(raw)
    if not value:
        return None
    compact = _ID_NOISE_RE.sub("", value)
    if not compact or _ALL_ZEROS_RE.match(compact):
        return None
    return value


def operation_id_from_glosa(detalle_glosa) -> str | None:
    """The "Id transaccion: ..." value from a movement's inline glosa.

    Returns None when the glosa is absent, empty, or carries no id line: a
    non-empty glosa with no id in it is a real, recurring shape, not an
    anomaly.
    """
    if not isinstance(detalle_glosa, (list, tuple)):
        return None
    for line in detalle_glosa:
        if not isinstance(line, str):
            continue
        match = _GLOSA_ID_RE.match(line)
        if match:
            value = _operation_id_or_none(match.group(1))
            if value is not None:
                return value
    return None


def operation_id_from_detail(payload) -> str | None:
    """The `transaccionId` from a `cartola/detalle-glosa` response.

    Only a 200 body carries one. The 501 ("Glosa aun no implementada", which is
    what a movement with a non-empty inline glosa answers) and the transient 503
    both mean "no id this run", never an error: the caller passes their bodies
    here and gets None.
    """
    if not isinstance(payload, dict):
        return None
    return _operation_id_or_none(payload.get("transaccionId"))


def needs_detail_glosa(raw) -> bool:
    """True when this movement's id has to be fetched with an extra request.

    Movements whose `detalleGlosa` is non-empty already carry the id inline and
    answer 501 to the endpoint, so asking for them is a wasted round trip (it
    skipped most of the calls in the observed window). The token and the account
    number are the request body, so a movement missing either can't be asked at
    all.
    """
    if not isinstance(raw, dict):
        return False
    if raw.get("detalleGlosa"):
        return False
    return bool(_text(raw.get("infoDataGlosaAdicional"))) and bool(_text(raw.get("numeroCuenta")))


def detail_glosa_body(raw) -> dict:
    """The `cartola/detalle-glosa` request body for one movement."""
    return {
        "infoDataGlosaAdicional": _text(raw.get("infoDataGlosaAdicional")),
        "numeroCuenta": _text(raw.get("numeroCuenta")),
    }


def cartola_has_more_pages(payload) -> bool:
    """True when `getCartola` says its window continues past what it returned.

    We cannot follow it (see the module docstring), so the caller logs a warning
    rather than silently truncating. The flag is a string ("N" on every cartola
    observed), so it is compared rather than taken for truthy.
    """
    if not isinstance(payload, dict):
        return False
    pagina = payload.get("pagina")
    if not isinstance(pagina, list) or not pagina:
        return False
    first = pagina[0]
    return isinstance(first, dict) and _flag_set(first.get("masPaginas"))


def _cartola_dates(raw) -> tuple[datetime.date | None, datetime.date | None]:
    """(occurred, posted) for one cartola row, from `fecha` and `fechaContable`.

    The bank reports both and they differ for most of the observed window: a
    charge stamped late one evening is posted a couple of days later, and it is
    the POSTING date the portal's movements table displays. We date the
    transaction by when it OCCURRED, because that is what `transaction_date`
    means and what the dashboard's charts and tables should be built on, and
    keep the posting date alongside it as recorded data.

    Two consequences worth knowing, both handled elsewhere:
      * the rows already in the database were written by fintself from the
        posting column, so an incoming movement often will not match its own
        stored row on the date. `db/writer.py`'s adoption lookup is tolerant of
        exactly that: it matches a stored row on either of the two dates, and
        corrects its dates when it adopts it.
      * `scheduled_month` follows the occurrence date, which is intended.

    `fecha` also carries the time to the second. It is deliberately not kept:
    a third column would have to be threaded through the envelope, the DB, the
    codegen and the writer for a value nothing reads, and the second is already
    what makes the bank's composite `id` nearly unique inside the fingerprint.
    """
    posted = _parse_date_ddmmyyyy(_text(raw.get("fechaContable")))
    occurred = None
    match = _CARTOLA_FECHA_RE.match(_text(raw.get("fecha")))
    if match:
        year, month, day = (int(part) for part in match.groups())
        try:
            occurred = datetime.date(year, month, day)
        except ValueError:
            occurred = None
    return occurred, posted


def parse_cartola_movement(raw, operation_id: str | None = None, currency: str = "CLP"):
    """One `getCartola` row -> a BanChileMovement (None when unusable).

    `monto` is unsigned and `tipo` carries the direction, so an unrecognised
    `tipo` is skipped rather than guessed: importing a credit as a charge is
    worse than importing nothing. The fallback identity is the bank's composite
    `id` plus `saldo` (the running ledger balance: every consecutive delta in
    the observed window equalled the signed `monto`, every value was distinct,
    and the values were identical across logins).

    `currency` is the account's, as picked in the dialog. The CLP path is
    exactly what it was before USD existed (whole pesos, `saldo` verbatim), so
    no CLP key moves. A USD row keeps its cents (`_usd_from_text`, number or
    string), and its `saldo` enters the fingerprint as a quantized Decimal so a
    cosmetic change in how the bank spells it cannot re-key the movement.
    `external_id_for` hashes a USD fingerprint with the currency in front, and
    the rows land on their own product, so they never meet a CLP key.

    Pending live verification (issue #82): no USD cartola row has been
    observed yet, so whether `monto`/`saldo` are numbers or strings, what the
    composite `id` looks like and whether `detalle-glosa` answers a
    `transaccionId` for USD rows are all assumptions this parser tolerates
    rather than facts it relies on.
    """
    if not isinstance(raw, dict):
        return None
    usd = currency != "CLP"
    monto = _usd_from_text(raw.get("monto")) if usd else parse_clp(_text(raw.get("monto")))
    if monto is None:
        return None
    tipo = _text(raw.get("tipo")).lower()
    if tipo == "cargo":
        amount = -abs(monto)
    elif tipo == "abono":
        amount = abs(monto)
    else:
        logger.warning("BanChile: skipping cartola movement with tipo %r", tipo)
        return None

    # A movement with no occurrence date is dated by its posting date (the
    # only date the bank gave), never the other way round: an occurrence date
    # must not be invented from nothing.
    occurred, posted = _cartola_dates(raw)
    tx_date = occurred if occurred is not None else posted
    if tx_date is None:
        return None

    if usd:
        bank_id = _fingerprint_value(raw.get("id"))
        saldo_amount = _usd_from_text(raw.get("saldo"))
        saldo = str(saldo_amount) if saldo_amount is not None else ""
    else:
        bank_id = _text(raw.get("id"))
        saldo = _text(raw.get("saldo"))
    if operation_id is None and not bank_id and not saldo:
        # Nothing stable left to key on; a positional id would re-import the
        # movement on the next scrape.
        return None

    return BanChileMovement(
        source="checking",
        product_kind="checking",
        description=_text(raw.get("descripcion")) or "Movimiento",
        amount=Decimal(amount),
        transaction_date=tx_date,
        accounting_date=posted,
        operation_id=operation_id,
        fingerprint=(bank_id, saldo),
        currency=currency,
    )


# The unbilled leg's identity fields, in fingerprint order.
_UNBILLED_IDENTITY = (
    "fechaTransaccionString",
    "fechaAutorizacionString",
    "horaAutorizacion",
    "montoCompra",
    "numeroTarjeta",
    "codigoComercioTBK",
)


def is_international(raw) -> bool:
    """True when an unbilled row is billed in USD (`origenTransaccion` "INT").

    The only reliable currency mark on this leg: "NAC" rows are CLP, and the
    `codigoMonedaOrigen`/`montoMonedaOrigen` pair describes the merchant's own
    currency (840 was reported on rows whose origin figure was in pesos).
    Anything but "INT" stays CLP, which is what every row was before #79.
    """
    return isinstance(raw, dict) and _text(raw.get("origenTransaccion")).upper() == "INT"


_UNSET_AUTHORIZATION_TIME = "00:00:00"


def merchant_category_code(raw_code) -> str | None:
    """An MCC as four digits ("742" -> "0742"); None for 0, blank or garbage.

    The portal sends a string; a bare integer is read the same way.
    """
    if isinstance(raw_code, int) and not isinstance(raw_code, bool):
        raw_code = str(raw_code)
    text = _text(raw_code)
    if not re.fullmatch(r"[0-9]{1,4}", text) or int(text) == 0:
        return None
    return text.zfill(4)


def is_pending_authorization(raw) -> bool:
    """True for an unsettled authorization: a charge (positive `montoCompra`)
    with a real `horaAutorizacion` and no `nombreComercio` (seen live 2026-12;
    settled rows report "00:00:00"). A payment or credit is never pending."""
    if not isinstance(raw, dict):
        return False
    monto = _number(raw.get("montoCompra"))
    if monto is None or monto <= 0:
        return False
    hora = _text(raw.get("horaAutorizacion"))
    return bool(hora) and hora != _UNSET_AUTHORIZATION_TIME and not _text(raw.get("nombreComercio"))


# No CLP/USD rate comes near 100 either way: an 840 figure off by this factor is pesos.
_CLP_PER_USD_FLOOR = Decimal(100)
_ORIGIN_AMOUNT_RE = re.compile(r"^-?\d+(\.\d+)?$")
# `original_amount` is NUMERIC(18,2): a larger figure is malformed, never a charge.
_ORIGIN_AMOUNT_CEILING = Decimal(10) ** 16


def _origin_amount(value) -> Decimal | None:
    """`montoMonedaOrigen` ("1234.56", or a JSON number) as a Decimal, or None."""
    if isinstance(value, str):
        text = value.strip()
        return Decimal(text) if _ORIGIN_AMOUNT_RE.match(text) else None
    number = _number(value)
    if number is None or not math.isfinite(number):
        return None
    return Decimal(repr(number))


def unbilled_original(raw, currency: str, amount: Decimal) -> tuple[Decimal, str] | None:
    """The merchant's (amount, ISO alpha currency) of an unbilled row, when trustworthy.

    An unsettled row repeats the billed amount (left None for a later run), and
    code 840 can carry a peso figure: recorded as CLP on a USD row, skipped on a CLP one.
    """
    alpha = currency_from_numeric(raw.get("codigoMonedaOrigen"))
    origin = _origin_amount(raw.get("montoMonedaOrigen"))
    if alpha is None or origin is None or origin == 0 or amount == 0:
        return None
    magnitude = abs(origin)
    if magnitude >= _ORIGIN_AMOUNT_CEILING:
        return None
    # An unsettled row repeats `montoCompra` as reported, before any rounding.
    reported = _origin_amount(raw.get("montoCompra"))
    if magnitude == abs(amount) or (reported is not None and magnitude == abs(reported)):
        return None
    if alpha == currency:
        if alpha != "USD" or magnitude < abs(amount) * _CLP_PER_USD_FLOOR:
            return None
        alpha = "CLP"
    elif alpha == "USD" and magnitude * _CLP_PER_USD_FLOOR > abs(amount):
        return None
    exponent = Decimal(1) if alpha == "CLP" else _CENTS
    signed = magnitude.quantize(exponent, rounding=ROUND_HALF_UP)
    if signed == 0 or signed >= _ORIGIN_AMOUNT_CEILING:
        return None
    return (-signed if amount < 0 else signed), alpha


def parse_unbilled_movement(raw):
    """One `movimientos-no-facturados` row -> a BanChileMovement (or None).

    This leg has no id of any kind, so the key is the description-free
    fingerprint below: posting date, authorisation date and time, amount, the
    card's last four and the Transbank merchant code.

    One list holds both currencies (`is_international`). A USD row's
    `montoCompra` is its billed amount with cents, kept exact and rendered in
    the fingerprint as a quantized Decimal ("12.30"); a CLP row is unchanged
    from before issue #79, key included. A USD row also records the key and
    amount the CLP-only code stored it under, for the misrouted-row cleanup.

    Unlike the billed leg, this one SIGNS its amounts: `montoCompra` is positive
    for a charge (spending, so a negative amount for us) and negative for a
    payment or refund, which the SPA renders as a `montoPago`. So the sign is
    simply flipped here, while `parse_billed_movement` has to read `grupo`.

    The date is `fechaTransaccion`, when the charge happened, read from the
    portal's own rendering of it (`fechaTransaccionString`) rather than from the
    epoch-millisecond twin, so no timezone conversion can shift it by a day.
    This leg reports no posting date at all, so `accounting_date` stays NULL.
    """
    if not isinstance(raw, dict):
        return None
    monto = _number(raw.get("montoCompra"))
    if monto is None:
        return None
    tx_date = _parse_date_ddmmyyyy(_text(raw.get("fechaTransaccionString")))
    if tx_date is None:
        return None

    description = (
        _text(raw.get("nombreComercio"))
        or _text(raw.get("glosaTransaccion"))
        or _text(raw.get("descripcionTransaccion"))
        or "Movimiento"
    )
    clp_fingerprint = tuple(_fingerprint_value(raw.get(key)) for key in _UNBILLED_IDENTITY)
    # `codigoPaisComercio` holds the country's NAME despite its key.
    location = card_location(raw.get("ciudad"), raw.get("codigoPaisComercio"))
    mcc = merchant_category_code(raw.get("rubroComercio"))
    pending = is_pending_authorization(raw)
    if not is_international(raw):
        clp_amount = Decimal(_legacy_clp_amount(monto))
        original = unbilled_original(raw, "CLP", clp_amount)
        return BanChileMovement(
            source="card_unbilled",
            product_kind="credit_card",
            description=description,
            amount=clp_amount,
            transaction_date=tx_date,
            operation_id=None,
            fingerprint=clp_fingerprint,
            location=location,
            merchant_category_code=mcc,
            is_pending=pending,
            original_amount=original[0] if original else None,
            original_currency=original[1] if original else None,
        )

    usd = _usd(raw.get("montoCompra"))
    if usd is None:
        return None
    original = unbilled_original(raw, "USD", -usd)
    return BanChileMovement(
        source="card_unbilled",
        product_kind="credit_card",
        description=description,
        amount=-usd,
        transaction_date=tx_date,
        operation_id=None,
        fingerprint=tuple(
            str(usd) if key == "montoCompra" else value
            for key, value in zip(_UNBILLED_IDENTITY, clp_fingerprint, strict=False)
        ),
        currency="USD",
        legacy_fingerprint=clp_fingerprint,
        legacy_amount=_legacy_clp_amount(monto),
        location=location,
        merchant_category_code=mcc,
        is_pending=pending,
        original_amount=original[0] if original else None,
        original_currency=original[1] if original else None,
    )


def parse_unbilled_movements(payload) -> list[BanChileMovement]:
    """Every usable row of a `movimientos-no-facturados` response."""
    if not isinstance(payload, dict):
        return []
    rows = payload.get("listaMovNoFactur")
    if not isinstance(rows, list):
        return []
    movements = []
    for raw in rows:
        movement = parse_unbilled_movement(raw)
        if movement is not None:
            movements.append(movement)
    return movements


_BARE_DDMM_RE = re.compile(r"^\d{4}$")
# The national statement's section whose amounts are unsigned (`grupo` carries
# the direction); every other section signs them (`parse_billed_movement`).
_OPERATIONS_SECTION = "seccionOperaciones"
_NATIONAL_SKIPPED_SECTIONS = frozenset({"seccionComprasEnCuotas"})
# A statement row's installment counter, "NN/NN" (observed as "01/NN").
_CUOTAS_RE = re.compile(r"^\s*(\d{1,3})\s*/\s*(\d{1,3})\s*$")


def is_later_installment(raw_cuotas) -> bool:
    """True for an installment counter past the first ("03/12"), else False."""
    match = _CUOTAS_RE.match(_text(raw_cuotas))
    return match is not None and int(match.group(1)) > 1


def section_tag(section: str) -> str:
    """A national statement section's key tag: "seccionFooBar" -> "FOOBAR".

    Derived from the section name rather than looked up, so a section the bank
    adds later is tagged too, and always the same way.
    """
    name = _text(section)
    if name.startswith("seccion"):
        name = name[len("seccion") :]
    return _ID_NOISE_RE.sub("", name).upper()


def billed_reference(raw_reference) -> str | None:
    """A billed row's reference, or None when it isn't one.

    The national format is "DDMM NNNNNNNN" (`numReferencia`) and the USD one
    "DDMM" + a 23-digit suffix (`numeroDocumento`). A suffix of all zeros, or
    no suffix at all (a bare "DDMM", which is a posting day and not an id), is
    the bank's way of saying there is none (observed on payment and commission
    rows), so it must never become a key: every such row would share it.
    """
    reference = _text(raw_reference)
    if not reference or _BARE_DDMM_RE.match(reference):
        return None
    parts = reference.split()
    suffix = parts[-1] if len(parts) > 1 else reference
    if _ALL_ZEROS_RE.match(suffix.replace(" ", "")):
        return None
    return reference


def parse_billed_movement(raw, fecha_facturacion: str = "", section: str = _OPERATIONS_SECTION):
    """One `transaccionesTarjetas` row -> a BanChileMovement (or None).

    `totales: true` rows are the section summary lines the SPA prints under
    each group and are dropped by `parse_billed_movements` before this is even
    called.

    Signs work differently on the two card legs, which is worth stating twice:
    the UNBILLED leg signs its amounts (a negative `montoCompra` is a payment or
    refund, which the SPA renders as a `montoPago`), while the BILLED leg does
    NOT. `montoTransaccion` was an unsigned magnitude on every row observed,
    the statement's own payment included, and `grupo` carries the direction. So
    a `grupo: "pagos"` row becomes income here; negating it would import the
    monthly card payment, typically the largest line on the statement, as a
    charge and roughly double the month's apparent spend.

    The date is `fechaTransaccion`, when the charge happened, read from the
    portal's own rendering of it (`fechaTransaccionString`). The statement's own
    `fechaFacturacion` is a billing-period boundary rather than a posting date
    for the row, and `numReferencia`'s "DDMM" prefix carries no year, so nothing
    here is a trustworthy posting date and `accounting_date` stays NULL.

    That holds for `seccionOperaciones` only. The other row-bearing sections
    (`seccionCargosImpuestosAbonos`: commissions, interest, stamp tax, debt
    transfers and merchant credits; `seccionProductosServiciosVoluntarios`)
    SIGN `montoTransaccion` like the unbilled leg: a charge is positive and a
    credit negative, and their `grupo` ("generico") says nothing about the
    direction. So outside `seccionOperaciones` the sign is simply flipped.

    The fallback identity (for a row whose reference is absent or all zeros) is
    date + amount + card + statement date; the merchant and the `grupo` name
    are deliberately excluded, since keying on either is the issue #56 bug.
    A row outside `seccionOperaciones` also carries its `section`, so a credit
    there can never share a key with an operations row; operations rows keep
    the four-field identity they were always stored under.

    The same goes for the reference: outside `seccionOperaciones` a row can
    carry the `numReferencia` of the purchase it applies to (the stamp tax
    "IMPUESTO DL 3475" does), so such a row's reference is qualified by its
    section's `reference_tag`. Operations rows keep the bare reference.
    """
    if not isinstance(raw, dict):
        return None
    monto = _number(raw.get("montoTransaccion"))
    if monto is None:
        return None
    tx_date = _parse_date_ddmmyyyy(_text(raw.get("fechaTransaccionString")))
    if tx_date is None:
        return None

    if section != _OPERATIONS_SECTION:
        amount = Decimal(-round(monto))
    elif _text(raw.get("grupo")).lower() == "pagos":
        amount = Decimal(round(abs(monto)))
    else:
        amount = Decimal(-round(monto))
    fingerprint = (
        _fingerprint_value(raw.get("fechaTransaccionString")),
        _fingerprint_value(raw.get("montoTransaccion")),
        _fingerprint_value(raw.get("nombreTarjeta")),
        _text(fecha_facturacion),
    )
    if section != _OPERATIONS_SECTION:
        fingerprint += (_text(section),)

    description = _text(raw.get("descripcion")) or _text(raw.get("comercio")) or "Movimiento"
    reference = billed_reference(raw.get("numReferencia"))
    tagged = reference is not None and section != _OPERATIONS_SECTION
    return BanChileMovement(
        source="card_billed",
        product_kind="credit_card",
        description=description,
        amount=amount,
        transaction_date=tx_date,
        operation_id=reference,
        fingerprint=fingerprint,
        statement_date=_text(fecha_facturacion),
        # The national statement reports the merchant's city, never a country.
        location=card_location(raw.get("ciudad"), None),
        later_installment=is_later_installment(raw.get("cuotas")),
        reference_tag=section_tag(section) if tagged else "",
    )


def _national_sections(payload: dict) -> list[str]:
    """The national statement's row-bearing `seccion*` keys, operations first.

    `seccionComprasEnCuotas` is left out: the SPA renders it as "Información
    Compra en Cuotas en Período", a report on installment plans whose billed
    installment is already a `seccionOperaciones` row (`grupo: "cuotas"`), so
    reading it would count the installment twice.
    """
    names = [
        name
        for name, value in payload.items()
        if isinstance(name, str)
        and name.startswith("seccion")
        and name not in _NATIONAL_SKIPPED_SECTIONS
        and isinstance(value, dict)
        and isinstance(value.get("transaccionesTarjetas"), list)
    ]
    return sorted(names, key=lambda name: name != _OPERATIONS_SECTION)


def _disambiguated(movement: BanChileMovement, raw_reference, seen: set[tuple]) -> BanChileMovement:
    """`movement` with a fingerprint no earlier row of its statement holds.

    Two reference-less rows can share every fallback field: two payments of
    the same amount on the same day, whose `numReferencia` suffixes are both
    all zeros ("0709 00000000" and "0809 00000000"). The first keeps its plain
    fingerprint, the key it was always stored under, so no stored row re-keys;
    only a repeat gets the raw `numReferencia` (its "DDMM" posting prefix
    differs) appended, and an occurrence counter if even that is shared.
    Statement rows come back in the same order on every read of a closed
    statement, so the repeat is the same row every time.
    """
    fingerprint = movement.fingerprint
    if fingerprint in seen:
        fingerprint = (*movement.fingerprint, _text(raw_reference))
        occurrence = 1
        while fingerprint in seen:
            occurrence += 1
            fingerprint = (*movement.fingerprint, _text(raw_reference), f"#{occurrence}")
    seen.add(fingerprint)
    if fingerprint == movement.fingerprint:
        return movement
    return replace(movement, fingerprint=fingerprint)


def _tagged_uniquely(movement: BanChileMovement, seen: set[tuple]) -> BanChileMovement:
    """`movement` with a `reference_tag` no earlier row of its statement holds.

    Only a row outside `seccionOperaciones` with a reference gets here. The
    first row of a section with a given reference keeps the plain section tag;
    a repeat (two charges of one section applying to the same purchase) gets
    an occurrence suffix. Statement rows come back in the same order on every
    read of a closed statement, so the repeat is the same row every time.
    References are compared as `external_id_for` normalises them, so two that
    differ only in spacing or punctuation still count as a repeat.
    """
    reference = _ID_NOISE_RE.sub("", movement.operation_id or "").upper()
    tag = movement.reference_tag
    occurrence = 1
    while (reference, tag) in seen:
        occurrence += 1
        tag = f"{movement.reference_tag}_{occurrence}"
    seen.add((reference, tag))
    if tag == movement.reference_tag:
        return movement
    return replace(movement, reference_tag=tag)


def parse_billed_movements(payload, fecha_facturacion: str = "") -> list[BanChileMovement]:
    """Every real row of a national `resumen-por-fecha` response.

    Every row-bearing section is read (see `_national_sections`), not only
    `seccionOperaciones`: commissions, interest, taxes and merchant credits
    live in `seccionCargosImpuestosAbonos`. Summary lines are dropped: the
    `totales: true` group totals, and the per-card "TOTAL TARJETA" subtotal,
    which has no `totales` flag but no transaction date either (and so is
    dropped by `parse_billed_movement`).

    A row outside `seccionOperaciones` that carries a reference gets a
    `reference_tag`, unique per (reference, tag) within the statement
    (`_tagged_uniquely`), so it never shares a key with the purchase whose
    `numReferencia` it repeats.
    """
    if not isinstance(payload, dict):
        return []
    movements = []
    seen: set[tuple] = set()
    tagged: set[tuple] = set()
    for section in _national_sections(payload):
        for raw in payload[section]["transaccionesTarjetas"]:
            if isinstance(raw, dict) and raw.get("totales"):
                continue  # a group summary line, not a movement
            movement = parse_billed_movement(raw, fecha_facturacion, section)
            if movement is None:
                continue
            if movement.operation_id is None:
                movement = _disambiguated(movement, raw.get("numReferencia"), seen)
            elif movement.reference_tag:
                movement = _tagged_uniquely(movement, tagged)
            movements.append(movement)
    return movements


# The USD statement's row-bearing sections. Each one's `transaccionesTarjetas`
# is null when the section is empty (it then carries `mensajeSinTransacciones`
# instead), and `numeroDeTransacciones` does not count the rows, so it is never
# read.
_INTERNATIONAL_SECTIONS = ("seccionPagos", "seccionCompras", "seccionComisiones")


def parse_international_billed_movement(raw, fecha_facturacion: str = "", section: str = ""):
    """One USD statement row -> a BanChileMovement (or None).

    Unlike the national leg, `montoDolar` is SIGNED from the bank's side, like
    the unbilled leg's `montoCompra`: purchases positive, payments and credits
    negative (a commissions row was a credit). So the sign is flipped and
    neither `grupo` nor the section is read for direction.

    The reference is `numeroDocumento`: purchases carry "DDMM" plus a 23-digit
    reference, while payments and commissions carry a bare "DDMM" or an
    all-zero suffix, which `billed_reference` reads as none. The "DDMM" is a
    posting day, not the transaction's, so no date is ever derived from it.
    `idMovimiento` and `idComprobante` are session tokens and never identity.
    The fallback fingerprint is the national one (date, amount, card, statement
    date) plus the raw `numeroDocumento` and the `section` the row came from:
    a payment and a credit can share the date, signed amount and card of one
    statement, and only those two fields (stable within a closed statement)
    tell them apart.
    """
    if not isinstance(raw, dict):
        return None
    monto = _number(raw.get("montoDolar"))
    usd = _usd(raw.get("montoDolar"))
    if monto is None or usd is None:
        return None
    tx_date = _parse_date_ddmmyyyy(_text(raw.get("fechaTransaccionString")))
    if tx_date is None:
        return None
    return BanChileMovement(
        source="card_billed",
        product_kind="credit_card",
        description=_text(raw.get("descripcion")) or "Movimiento",
        amount=-usd,
        transaction_date=tx_date,
        operation_id=billed_reference(raw.get("numeroDocumento")),
        fingerprint=(
            _fingerprint_value(raw.get("fechaTransaccionString")),
            str(usd),
            _text(raw.get("tituloTarjeta")),
            _text(fecha_facturacion),
            _text(raw.get("numeroDocumento")),
            _text(section),
        ),
        currency="USD",
        legacy_amount=_legacy_clp_amount(monto),
        statement_date=_text(fecha_facturacion),
        # `pais` is the country's name; `codigoPais` was null on every row
        # observed and is only a fallback.
        location=card_location(
            raw.get("ciudadComercio"),
            _text(raw.get("pais")) or _text(raw.get("codigoPais")),
        ),
    )


def parse_international_billed_movements(
    payload, fecha_facturacion: str = ""
) -> list[BanChileMovement]:
    """Every real row of a USD `resumen-por-fecha` response, summaries dropped.

    Reference-less rows that share a fingerprint are told apart as on the
    national leg (`_disambiguated`).
    """
    if not isinstance(payload, dict):
        return []
    movements = []
    seen: set[tuple] = set()
    for name in _INTERNATIONAL_SECTIONS:
        seccion = payload.get(name)
        rows = seccion.get("transaccionesTarjetas") if isinstance(seccion, dict) else None
        if not isinstance(rows, list):
            continue
        for raw in rows:
            if isinstance(raw, dict) and raw.get("totales"):
                continue  # a section total, not a movement
            movement = parse_international_billed_movement(raw, fecha_facturacion, name)
            if movement is None:
                continue
            if movement.operation_id is None:
                movement = _disambiguated(movement, raw.get("numeroDocumento"), seen)
            movements.append(movement)
    return movements


def statement_dates(payload, limit: int) -> list[str]:
    """The newest `limit` national statement dates from `fechas-facturacion`.

    The response lists them newest first; only periods that actually have a
    national statement are worth asking for.
    """
    if not isinstance(payload, dict) or limit <= 0:
        return []
    lista = payload.get("listaNacional")
    if not isinstance(lista, list):
        return []
    dates = [
        _text(entry.get("fechaFacturacion"))
        for entry in lista
        if isinstance(entry, dict)
        and entry.get("existeEstadoCuentaNacional")
        and _text(entry.get("fechaFacturacion"))
    ]
    return dates[:limit]


def international_statement_dates(payload, limit: int) -> list[str]:
    """The newest `limit` USD statement dates from `fechas-facturacion`.

    `listaInternacional` mirrors `listaNacional`, but its flag is spelled "S"
    rather than "1", so it is compared rather than taken for truthy ("N" is a
    non-empty string too).
    """
    if not isinstance(payload, dict) or limit <= 0:
        return []
    lista = payload.get("listaInternacional")
    if not isinstance(lista, list):
        return []
    dates = [
        _text(entry.get("fechaFacturacion"))
        for entry in lista
        if isinstance(entry, dict)
        and _flag_set(entry.get("existeEstadoCuentaInternacional"))
        and _text(entry.get("fechaFacturacion"))
    ]
    return dates[:limit]


def _flag_set(value) -> bool:
    """A portal yes/no flag: True, 1, or "1", "S", "SI", "Y", "YES", "TRUE" (any case)."""
    if isinstance(value, bool):
        return value
    if isinstance(value, int):
        return value == 1
    return _text(value).upper() in {"1", "S", "SI", "Y", "YES", "TRUE"}


def _statement_amount(value, currency: str) -> float | None:
    """A `resumen` amount: whole pesos for CLP, cents for USD (None if absent)."""
    if currency == "USD":
        usd = _usd(value)
        return float(usd) if usd is not None else None
    number = _number(value)
    if number is None or not math.isfinite(number):
        return None
    return float(round(number))


def parse_statement_summary(payload, currency: str) -> BanChileStatement | None:
    """The `resumen` of one `resumen-por-fecha` response (None when unusable).

    The national and the USD statement share the `resumen` keys; its dates are
    "DD/MM/YYYY" strings. A statement whose own closing date does not parse,
    or that the bank says does not exist (`existeEstadoCuenta: false`), yields
    None: its figures could not be tied to a statement. Any other field that is
    missing or garbled is just None.
    """
    if not isinstance(payload, dict) or payload.get("existeEstadoCuenta") is False:
        return None
    resumen = payload.get("resumen")
    if not isinstance(resumen, dict):
        return None
    statement_date = _parse_date_ddmmyyyy(_text(resumen.get("fechaFacturacionActual")))
    if statement_date is None:
        return None
    payments = _statement_amount(resumen.get("totalPagos"), currency)
    return BanChileStatement(
        currency=currency,
        statement_date=statement_date,
        next_statement_date=_parse_date_ddmmyyyy(_text(resumen.get("fechaProximaFacturacion"))),
        payment_due_date=_parse_date_ddmmyyyy(_text(resumen.get("fechaVencimientoFacturacion"))),
        billed_amount=_statement_amount(resumen.get("montoFacturado"), currency),
        minimum_payment=_statement_amount(resumen.get("pagoMinimo"), currency),
        previous_balance=_statement_amount(resumen.get("saldoAnteriorFacturado"), currency),
        payments=None if payments is None else abs(payments),
        transferred_to_local_currency=(
            _statement_amount(resumen.get("traspasoMonedaNac"), currency)
            if currency == "USD"
            else None
        ),
    )


def _iso_date(fecha: str) -> datetime.date | None:
    try:
        return datetime.date.fromisoformat(fecha)
    except ValueError:
        return None


def _statement_order(fecha: str) -> datetime.date:
    """Sort key for a statement read: its ISO date, unknown ones last."""
    return _iso_date(fecha) or datetime.date.max


def billed_leg_from_statements(
    statements: list[tuple[str, dict]], parse: Callable, currency: str, missing: int = 0
) -> BilledLegRead:
    """One statement leg's movements and newest summary, oldest statement first.

    `statements` pairs each `resumen-por-fecha` payload with the ISO
    `fechaFacturacion` it was requested with ("" when unknown). They are parsed
    oldest first, so a movement printed on two statements (an installment
    purchase, say) reaches the writer first with the statement that billed it
    first; the writer never replaces a stored statement date. A payload with no
    known date sorts last: it is the SPA's own default load, the newest.

    A statement whose `resumen` names another closing date than the one it was
    requested with (a replay the portal answered with another period) keeps
    its rows, keys unchanged, but tags none of them (`billing_unknown`): read
    oldest first, a wrong date would otherwise be stored for good.

    The summary kept is the one with the latest closing date; None when no
    statement had a usable `resumen`. It is marked not `leg_complete` when
    `missing` requested statements never answered, or any statement read had
    no usable `resumen` or answered another closing date.
    """
    movements: list[BanChileMovement] = []
    newest: BanChileStatement | None = None
    complete = missing == 0
    for fecha, payload in sorted(statements, key=lambda read: _statement_order(read[0])):
        rows = parse(payload, fecha)
        summary = parse_statement_summary(payload, currency)
        requested = _iso_date(fecha)
        if summary is None:
            complete = False
        if summary is not None and requested is not None and summary.statement_date != requested:
            complete = False
            logger.warning(
                "BanChile: a %s statement asked for one closing date answered "
                "another; its %d rows are not tagged",
                currency,
                len(rows),
            )
            rows = [replace(m, statement_date="", billing_unknown=True) for m in rows]
        movements.extend(rows)
        if summary is not None and (
            newest is None or summary.statement_date > newest.statement_date
        ):
            newest = summary
    if newest is not None and not complete:
        newest = replace(newest, leg_complete=False)
    return BilledLegRead(dedupe_movements(movements), newest)


def drop_unbilled_duplicates(
    movements: list[BanChileMovement],
) -> list[BanChileMovement]:
    """Drop an unbilled charge this same scrape also saw on the billed leg.

    A charge billed between two runs is briefly visible on both legs at once,
    and the two legs key differently by construction (a fingerprint while
    unbilled, its `numReferencia` once billed), so `dedupe_movements` cannot
    see them as one: the scrape would carry two movements for one charge and
    the writer would insert two rows, the second of which never gets revisited.
    The billed row carries the bank's own reference, so it is the one to keep.

    Matching is on product kind, currency, date and signed amount, one-to-one:
    N unbilled charges are dropped only against N billed ones, so a genuinely
    repeated same-day charge that is still unbilled survives. The currency keeps
    a USD charge from ever matching a CLP one; the sign matters because an
    amount-only match paired unrelated USD rows in the observed data (the two
    USD legs share the date and the signed amount of a charge exactly).

    A dropped USD unbilled row hands its legacy key to the billed row that
    replaced it, so the misrouted-row cleanup can still match it exactly, and
    any dropped row fills the gaps in the billed row's location
    (`merge_locations`) and hands it its merchant category code, which the
    statement rows do not report, and its original amount and currency,
    which the billed leg never reports with a currency.
    """

    def key_of(movement: BanChileMovement) -> tuple:
        return (
            movement.product_kind,
            movement.currency,
            movement.transaction_date,
            movement.amount,
        )

    billed: dict[tuple, list[int]] = {}
    for index, movement in enumerate(movements):
        if movement.source == "card_billed":
            billed.setdefault(key_of(movement), []).append(index)
    if not billed:
        return movements

    result = list(movements)
    dropped: set[int] = set()
    for index, movement in enumerate(movements):
        if movement.source != "card_unbilled":
            continue
        slots = billed.get(key_of(movement))
        if not slots:
            continue
        twin = slots.pop(0)
        dropped.add(index)
        if movement.legacy_fingerprint and not result[twin].legacy_fingerprint:
            result[twin] = replace(
                result[twin],
                legacy_fingerprint=movement.legacy_fingerprint,
                legacy_amount=movement.legacy_amount,
            )
        if movement.original_currency and not result[twin].original_currency:
            result[twin] = replace(
                result[twin],
                original_amount=movement.original_amount,
                original_currency=movement.original_currency,
            )
        merged = merge_locations(result[twin].location, movement.location)
        if merged != result[twin].location:
            result[twin] = replace(result[twin], location=merged)
        if result[twin].merchant_category_code is None and movement.merchant_category_code:
            result[twin] = replace(
                result[twin], merchant_category_code=movement.merchant_category_code
            )
    kept = [movement for index, movement in enumerate(result) if index not in dropped]
    if dropped:
        logger.info(
            "BanChile: %d unbilled charge(s) dropped; already read as billed",
            len(dropped),
        )
    return kept


def cartola_account_number(payload) -> str:
    """Which account a `getCartola` payload belongs to ("" when it says nothing).

    Read off the movements themselves (every row carries `numeroCuenta`), so
    the account loop can tell a genuine second account from the dialog handing
    back the same one. The value is only ever compared, never logged or stored.
    """
    movimientos = payload.get("movimientos") if isinstance(payload, dict) else None
    if not isinstance(movimientos, list):
        return ""
    for raw in movimientos:
        if isinstance(raw, dict):
            number = _text(raw.get("numeroCuenta"))
            if number:
                return number
    return ""


def _currency_code(value) -> str:
    """`value` as "CLP" or "USD" (any case); "" for anything else.

    Only a recognised code is ever judged: a value we have not seen (a
    renamed field, a label instead of a code) must not reject a cartola.
    """
    code = _text(value).upper()
    return code if code in _CURRENCY_OPTION_RES else ""


def _requested_currency(request_body) -> str:
    """The currency a `getCartola` request asked for ("" when it doesn't say).

    The request names the account in `cuentaSeleccionada`, `moneda` included.
    Unverified on a live USD drive, so only a recognised code counts.
    """
    if not isinstance(request_body, dict):
        return ""
    selected = request_body.get("cuentaSeleccionada")
    if not isinstance(selected, dict):
        return ""
    return _currency_code(selected.get("moneda"))


def cartola_mismatch(payload, currency: str, read_accounts=frozenset(), request_body=None) -> str:
    """Why a captured `getCartola` payload is not the one a drive asked for.

    "" when it is. Once the SPA remembers an account it fetches that
    account's cartola by itself whenever the route renders, so a capture can
    hold a payload for the wrong account: a USD drive must never take a CLP
    cartola (its rows would be stored as USD), and a later CLP drive must not
    take an account already read. The payload's own `moneda` is checked, and
    so is the one its request asked for (`request_body`), which still tells
    an empty or `moneda`-less payload apart; neither is judged when absent or
    not a recognised code ("CLP", "USD").
    """
    moneda = _currency_code(payload.get("moneda")) if isinstance(payload, dict) else ""
    moneda = moneda or _requested_currency(request_body)
    if moneda and moneda != currency:
        return f"stale cartola (moneda {moneda})"
    account = cartola_account_number(payload)
    if account and account in read_accounts:
        return _STALE_ACCOUNT
    return ""


def dedupe_movements(movements: list[BanChileMovement]) -> list[BanChileMovement]:
    """Drop movements repeated within one read, keeping the first of each.

    A checking account read twice (the dialog re-drive below) or a statement
    replayed for a period already captured would otherwise yield the same rows
    again. Identity here is the movement's own identity fields, never its
    position.
    """
    seen: set[tuple] = set()
    unique: list[BanChileMovement] = []
    for movement in movements:
        key = (
            movement.source,
            movement.currency,
            movement.operation_id,
            movement.reference_tag,
            movement.fingerprint,
        )
        if key in seen:
            continue
        seen.add(key)
        unique.append(movement)
    return unique


# --- Browser plumbing ---------------------------------------------------------

# Every endpoint is a POST under this base on the portal host, authenticated by
# the session cookie alone: no bearer token, no extra header.
_CARTOLA_FRAGMENT = "movimientos/getCartola"
_DETALLE_GLOSA_PATH = (
    "/mibancochile/rest/persona/bff-pper-prd-cta-movimientos/movimientos/cartola/detalle-glosa"
)
_UNBILLED_FRAGMENT = "movimientos-no-facturados"
_FECHAS_FACTURACION_FRAGMENT = "estadocuenta/fechas-facturacion"
_BILLED_FRAGMENT = "estadocuenta/nacional/resumen-por-fecha"
_BILLED_USD_FRAGMENT = "estadocuenta/internacional/resumen-por-fecha"

_MOVIMIENTOS_ROUTE = "#/movimientos/cuenta/saldos-movimientos"
_BILLED_ROUTE = "#/tarjeta-credito/consultar/facturados"

# The movements route opens a Material dialog ("Seleccione una cuenta") that
# defaults to the USD account, and `getCartola` does not fire until it is
# cleared: pick the currency, pick the account radio, press Aceptar. The
# options read "(USD)" and "(CLP)"; the radios only list the accounts of the
# picked currency. The USD radio was observed unchecked, labelled "Cuenta
# Corriente ... (USD)", with an id that changes between renders, so it is found
# by that label and clicked through its own `label` child, never by id.
#
# The dialog only opens by itself until an account has been chosen once: the
# SPA then remembers that account for the rest of the browser session, and the
# route (a hash change, a return home, even a reload) renders that account's
# cartola straight away with no dialog. The cartola page's "SELECCIONAR OTRA
# CUENTA" button reopens the same dialog, so every drive after the first goes
# through it. The button is only live once that view has settled (it fetches
# the remembered account's cartola first): a click while it still renders does
# nothing, so the click waits for that fetch and is retried, bounded.
_CURRENCY_SELECT_SELECTOR = "mat-select[name=monedas]"
_REOPEN_DIALOG_NAME_RE = re.compile(r"SELECCIONAR\s+OTRA\s+CUENTA", re.I)
# How often the dialog step looks for the select or the reopen button.
_DIALOG_POLL_MS = 250
# The longest wait for the remembered view's own cartola before clicking.
_REMEMBERED_SETTLE_MS = 4_000
# After a reopen click, how long the select gets to show before a retry.
_DIALOG_OPEN_WAIT_MS = 5_000
_REOPEN_CLICKS = 3
# Before Aceptar: how long an automatic cartola still in flight may take.
_IN_FLIGHT_WAIT_MS = 10_000
# After Aceptar: once only stale cartolas have come, how much longer to wait
# for the right one before giving up (the full budget would cost 30-60 s).
_STALE_GRACE_MS = 8_000
# Before a card leg clicks the dashboard shortcut: how long the dashboard gets
# to render, and the pause once it had to be waited for.
_DASHBOARD_READY_MS = 15_000
_DASHBOARD_SETTLE_MS = 1_500
_DASHBOARD_POLL_MS = 500
# Most matches `_visible_count` looks for: the lists here hold a handful.
_MAX_DIALOG_ITEMS = 20
_CURRENCY_OPTION_SELECTOR = "mat-option"
_ACCOUNT_RADIO_SELECTOR = "mat-radio-button"
_MODAL_ACCEPT_SELECTOR = "#modalPrimaryBtn button"
_CURRENCY_OPTION_RES = {
    "CLP": re.compile(r"\bCLP\b", re.I),
    "USD": re.compile(r"\bUSD\b", re.I),
}
# Only the USD drive filters radios by label; the CLP one keeps its positional
# pick, unchanged since issue #57.
_ACCOUNT_LABEL_RES = {"USD": re.compile(r"\(\s*USD\s*\)", re.I)}

# Movement surfaces are slower than a balance read (the cartola arrives after a
# dialog round trip), so they reuse banchile_web's escalating render budgets.
_DIALOG_SETTLE_MS = 600
# The per-movement id call is one extra request each. Space them so a scrape
# never looks like a burst, and bound the total: only movements with no inline
# glosa need one, and a run that wants far more than that is a signal, not a
# licence to hammer.
_GLOSA_PAUSE_MS = 300
_MAX_GLOSA_CALLS = 80
# One radio per account of the chosen currency. The dialog is driven once per
# account (see `_read_checking_movements`), so this bounds the drives.
_MAX_CHECKING_ACCOUNTS = 4
# How far back the billed leg reads. The unbilled leg only covers the current
# cycle, so reading the newest two statements covers a charge that crossed the
# billing boundary since the last run (the crossing is what issue #56 is about)
# without walking the whole history on every scrape. A one-off backfill raises
# it with BANCHILE_BILLED_STATEMENTS (the portal lists twelve periods).
_BILLED_STATEMENTS_ENV = "BANCHILE_BILLED_STATEMENTS"
_DEFAULT_BILLED_STATEMENTS = 2
_MAX_BILLED_STATEMENTS = 12


def billed_statement_count() -> int:
    """How many statements per currency the billed legs read (default 2).

    `BANCHILE_BILLED_STATEMENTS` overrides it, between 1 and 12; anything else
    (blank, not a whole number, out of range) is logged and the default used,
    so a typo can never stop the billed legs or walk an unbounded history.
    """
    raw = os.environ.get(_BILLED_STATEMENTS_ENV, "").strip()
    if not raw:
        return _DEFAULT_BILLED_STATEMENTS
    try:
        count = int(raw)
    except ValueError:
        count = 0
    if not 1 <= count <= _MAX_BILLED_STATEMENTS:
        logger.warning(
            "Ignoring %s=%r (expected 1 to %d); using %d",
            _BILLED_STATEMENTS_ENV,
            raw,
            _MAX_BILLED_STATEMENTS,
            _DEFAULT_BILLED_STATEMENTS,
        )
        return _DEFAULT_BILLED_STATEMENTS
    return count


# Two layers bound each in-page POST: `_evaluate_bounded` gives up on the
# whole call after `_POST_JSON_CALL_TIMEOUT_MS`, even if the renderer stops
# answering, and inside the page the fetch (body included) aborts after
# `_POST_JSON_TIMEOUT_MS`, so a slow server ends as a clean (0, None) first.
# Both POSTs are read-only queries (a glosa lookup, a statement replay), so the
# re-run `_evaluate_bounded` may do after a context swap is harmless.
_POST_JSON_TIMEOUT_MS = 20_000
_POST_JSON_CALL_TIMEOUT_MS = _POST_JSON_TIMEOUT_MS + 5_000
_POST_JSON_JS = """
async ({url, body, timeoutMs}) => {
  const signal = typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs) : undefined;
  const response = await fetch(url, {
    method: 'POST',
    credentials: 'include',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body),
    signal,
  });
  let payload = null;
  try { payload = await response.json(); } catch (error) { payload = null; }
  return {status: response.status, payload: payload};
}
"""


class _JsonCapture:
    """Collect the SPA's own JSON calls whose URL contains `fragment`.

    We read the portal's responses rather than composing requests because the
    card endpoints take a descriptor we never observed being derived (see the
    module docstring). Both halves are kept: the response body is the data, and
    the request body is what lets the billed leg replay an older statement.
    Every callback is defensive: an event handler that raises would surface as
    an unrelated Playwright error much later. `response.json()` takes no
    timeout, but the sync API runs each event handler in its own greenlet, so
    a body that never arrives parks that handler only, never the read.
    """

    def __init__(self, page, fragment: str) -> None:
        self.page = page
        self.fragment = fragment
        self.payloads: list[dict] = []
        self.requests: list[dict] = []
        # The request body behind each payload (None when unknown). `started`
        # counts every matching request, whatever its body, and `finished`
        # every one that ended: answered (200 or not) or failed (aborted,
        # cancelled), so a dropped call is never in flight forever.
        self.payload_requests: list[dict | None] = []
        self.started = 0
        self.finished = 0

    def in_flight(self) -> bool:
        """True while a matching request has neither been answered nor failed."""
        return self.started > self.finished

    def clear(self) -> None:
        self.payloads.clear()
        self.requests.clear()
        self.payload_requests.clear()
        self.started = 0
        self.finished = 0

    def _on_request(self, request) -> None:
        try:
            if self.fragment not in (request.url or ""):
                return
            self.started += 1
            data = request.post_data_json
            if isinstance(data, dict):
                self.requests.append({"url": request.url, "body": data})
        except Exception:
            pass

    def _on_request_failed(self, request) -> None:
        try:
            if self.fragment in (request.url or ""):
                self.finished += 1
        except Exception:
            pass

    def _on_response(self, response) -> None:
        try:
            if self.fragment not in (response.url or ""):
                return
            self.finished += 1
            if response.status != 200:
                return
            payload = response.json()
            if isinstance(payload, dict):
                self.payloads.append(payload)
                self.payload_requests.append(_request_body(response))
        except Exception:
            pass

    def __enter__(self) -> "_JsonCapture":
        try:
            self.page.on("request", self._on_request)
            self.page.on("response", self._on_response)
            self.page.on("requestfailed", self._on_request_failed)
        except Exception:
            logger.debug("BanChile: could not attach a %s listener", self.fragment)
        return self

    def __exit__(self, *exc) -> Literal[False]:
        for event, handler in (
            ("request", self._on_request),
            ("response", self._on_response),
            ("requestfailed", self._on_request_failed),
        ):
            try:
                self.page.remove_listener(event, handler)
            except Exception:
                pass
        return False


def _request_body(response) -> dict | None:
    """The JSON body of the request behind `response` (None when unknown)."""
    try:
        body = response.request.post_data_json
    except Exception:
        return None
    return body if isinstance(body, dict) else None


def _wait_for_payload(page, capture: _JsonCapture, timeout_ms: int) -> dict | None:
    """Poll until `capture` has a payload, the budget runs out, or we go astray.

    Playwright's sync event handlers only run while the caller is inside a wait,
    so the polling `wait_for_timeout` is what lets the capture fill.
    """
    deadline = time.monotonic() + timeout_ms / 1000
    while True:
        if capture.payloads:
            return capture.payloads[-1]
        if not _on_portal(page):
            return None
        if time.monotonic() >= deadline:
            return None
        page.wait_for_timeout(500)


def _wait_for_cartola(
    page, capture: _JsonCapture, timeout_ms: int, currency: str, read_accounts
) -> tuple[dict | None, str]:
    """Wait for the drive's own `getCartola` payload; (None, reason) if none came.

    Payloads that `cartola_mismatch` rejects are skipped and the wait goes on,
    so a late automatic fetch of the remembered account cannot stand in for
    the one Aceptar asked for. A mismatched payload is never returned. Once
    one has been seen the wait only lasts `_STALE_GRACE_MS` more: the SPA has
    answered, just not with the account asked for.
    """
    deadline = time.monotonic() + timeout_ms / 1000
    checked = 0
    stale = ""
    while True:
        while checked < len(capture.payloads):
            payload = capture.payloads[checked]
            request_body = capture.payload_requests[checked]
            checked += 1
            mismatch = cartola_mismatch(payload, currency, read_accounts, request_body)
            if not mismatch:
                return payload, ""
            logger.debug("BanChile: skipping a captured cartola: %s", mismatch)
            if not stale:
                deadline = min(deadline, time.monotonic() + _STALE_GRACE_MS / 1000)
            stale = mismatch
        if not _on_portal(page):
            return None, "left the portal"
        if time.monotonic() >= deadline:
            return None, stale or f"no getCartola response within {timeout_ms} ms"
        page.wait_for_timeout(500)


def _post_json(page, url: str, body: dict) -> tuple[int, dict | None]:
    """POST `body` to `url` from inside the authenticated page.

    Returns (status, payload); (0, None) when the call could not be made at all.
    Callers treat every non-200 as "no data", never as fatal.
    """
    try:
        result = _evaluate_bounded(
            page,
            _POST_JSON_JS,
            {"url": url, "body": body, "timeoutMs": _POST_JSON_TIMEOUT_MS},
            _POST_JSON_CALL_TIMEOUT_MS,
        )
    except Exception as exc:
        log_unexpected(logger, _INSTITUTION, f"the POST to {safe_location(url)}", exc)
        return 0, None
    if not isinstance(result, dict):
        return 0, None
    payload = result.get("payload")
    return int(result.get("status") or 0), payload if isinstance(payload, dict) else None


# --- Checking: the cartola behind the account dialog --------------------------


# The dialog drive, step by step. Each step reports how it went instead of a
# bare bool, so a failing drive names the step that failed (issue #82: the
# first USD attempt failed every retry and the logs could not say where).
_STEP_OK = "ok"
_STEP_ABSENT = "absent"  # the dialog has nothing in this currency
_STEP_FAILED = "failed"
_STALE_ACCOUNT = "stale cartola (an account already read)"


@dataclass(frozen=True)
class _StepResult:
    status: str
    reason: str = ""


@dataclass(frozen=True)
class _RadioPick:
    """What the account step found: how many radios, and whether it clicked."""

    count: int
    status: str
    reason: str = ""


@dataclass(frozen=True)
class _CartolaDrive:
    """One dialog drive. `no_account` means the currency has no account at all."""

    payload: dict | None = None
    accounts: int = 0
    no_account: bool = False
    # The dialog answered with an account this attempt already read.
    repeated_account: bool = False


def matching_option_index(option_texts: list[str], currency: str) -> int | None:
    """Which currency option to click (None when no option is `currency`'s)."""
    option_re = _CURRENCY_OPTION_RES[currency]
    for index, text in enumerate(option_texts):
        if option_re.search(text or ""):
            return index
    return None


def matching_radio_indices(radio_labels: list[str], currency: str) -> list[int]:
    """The radios that belong to `currency`'s accounts, in dialog order.

    Every radio for CLP (its positional pick predates labels and stays as it
    was); only the radios whose label carries "(USD)" for USD.
    """
    label_re = _ACCOUNT_LABEL_RES.get(currency)
    if label_re is None:
        return list(range(len(radio_labels)))
    return [i for i, label in enumerate(radio_labels) if label_re.search(label or "")]


def _visible_count(locator) -> int:
    """How many of `locator`'s matches are visible, in order, up to `_MAX_DIALOG_ITEMS`.

    `Locator.count()` takes no timeout; `is_visible` runs under the page's
    default one and never waits for a match, so each probe is bounded and the
    first missing index ends the count. Raises like the calls it makes.
    """
    count = 0
    while count < _MAX_DIALOG_ITEMS and locator.nth(count).is_visible():
        count += 1
    return count


def _visible_now(page, selector: str) -> bool:
    """True when `selector`'s first match is visible right now (never raises)."""
    try:
        return bool(page.locator(selector).first.is_visible())
    except Exception:
        return False


def _reopen_button(page):
    """The visible "SELECCIONAR OTRA CUENTA" button (a hidden twin is skipped)."""
    return page.get_by_role("button", name=_REOPEN_DIALOG_NAME_RE).filter(visible=True).first


def _reopen_button_visible(page) -> bool:
    try:
        return bool(_reopen_button(page).is_visible())
    except Exception:
        return False


def _ms_left(deadline: float) -> int:
    return max(0, int((deadline - time.monotonic()) * 1000))


def _wait_until(page, condition: Callable[[], bool], timeout_ms: int) -> bool:
    """Poll `condition` through the page clock until it holds or time runs out."""
    deadline = time.monotonic() + timeout_ms / 1000
    while True:
        if condition():
            return True
        if time.monotonic() >= deadline:
            return False
        page.wait_for_timeout(_DIALOG_POLL_MS)


def _open_dialog(page, capture: "_JsonCapture", timeout_ms: int) -> _StepResult:
    """Make sure the account dialog is open, reopening it when it is not.

    The route shows the dialog by itself only while no account is remembered
    (see `_REOPEN_DIALOG_NAME_RE`); otherwise it renders the remembered
    account's cartola, whose "SELECCIONAR OTRA CUENTA" button opens the same
    dialog. Waits for whichever of the two shows first within the budget. On
    the remembered path it first lets that view settle (its automatic
    `getCartola` captured, or `_REMEMBERED_SETTLE_MS`), then clicks and checks
    that the select appeared, retrying up to `_REOPEN_CLICKS` times.
    """
    deadline = time.monotonic() + timeout_ms / 1000
    while True:
        if _visible_now(page, _CURRENCY_SELECT_SELECTOR):
            return _StepResult(_STEP_OK)
        if _reopen_button_visible(page):
            break
        if not _on_portal(page):
            return _StepResult(_STEP_FAILED, "left the portal")
        if time.monotonic() >= deadline:
            return _StepResult(_STEP_FAILED, "dialog did not open; reopen button not found")
        page.wait_for_timeout(_DIALOG_POLL_MS)

    logger.debug("BanChile: an account is remembered; reopening the dialog")
    if not _wait_until(
        page,
        lambda: bool(capture.payloads),
        min(_REMEMBERED_SETTLE_MS, _ms_left(deadline)),
    ):
        logger.debug("BanChile: the remembered cartola did not arrive; clicking anyway")
    page.wait_for_timeout(_DIALOG_SETTLE_MS)
    clicks = 0
    # The first click always happens, even if settling used up the budget; a
    # click that hangs only costs one retry's share, so the retries still run.
    while clicks < _REOPEN_CLICKS and (clicks == 0 or _ms_left(deadline) > 0):
        clicks += 1
        try:
            _reopen_button(page).click(
                timeout=max(1_000, min(_DIALOG_OPEN_WAIT_MS, _ms_left(deadline)))
            )
        except Exception:
            logger.debug("BanChile: reopen click %d raised", clicks, exc_info=True)
            page.wait_for_timeout(_DIALOG_SETTLE_MS)
            continue
        if _wait_until(
            page,
            lambda: _visible_now(page, _CURRENCY_SELECT_SELECTOR),
            min(_DIALOG_OPEN_WAIT_MS, _ms_left(deadline)),
        ):
            return _StepResult(_STEP_OK)
        logger.debug("BanChile: reopen click %d did not open the dialog", clicks)
    return _StepResult(
        _STEP_FAILED, f"reopen button did not open the dialog after {clicks} click(s)"
    )


def _select_currency(page, currency: str, timeout_ms: int) -> _StepResult:
    """Open the dialog's currency select and pick `currency` (it defaults to USD).

    USD is picked explicitly too rather than trusted as the default, so both
    drives go through the same steps. `_STEP_ABSENT` means the list opened with
    another currency recognised and none of its options is `currency`'s; an
    empty or unrecognised list is a failure, since that is what a slow render
    looks like.
    """
    try:
        select = page.locator(_CURRENCY_SELECT_SELECTOR).first
        try:
            select.wait_for(state="visible", timeout=timeout_ms)
        except Exception as error:
            # Type only: a visibility wait's traceback is just the timeout.
            logger.warning(
                "BanChile: currency select never became visible (%s)", type(error).__name__
            )
            return _StepResult(_STEP_FAILED, "currency select not visible")
        select.click()
        page.wait_for_timeout(_DIALOG_SETTLE_MS)
        options = page.locator(_CURRENCY_OPTION_SELECTOR)
        texts = [options.nth(i).inner_text() or "" for i in range(_visible_count(options))]
        # The count and the currencies recognised, never the raw option text.
        recognised = [
            c for c in _CURRENCY_OPTION_RES if matching_option_index(texts, c) is not None
        ]
        logger.debug("BanChile: %d currency option(s); recognised: %s", len(texts), recognised)
        if not texts:
            return _StepResult(_STEP_FAILED, "currency list did not open")
        if not recognised:
            return _StepResult(_STEP_FAILED, "no currency option recognised")
        index = matching_option_index(texts, currency)
        if index is None:
            return _StepResult(_STEP_ABSENT, f"no {currency} option")
        options.nth(index).click()
        page.wait_for_timeout(_DIALOG_SETTLE_MS)
        return _StepResult(_STEP_OK)
    except Exception as error:
        log_unexpected(logger, _INSTITUTION, "the currency select", error)
        return _StepResult(_STEP_FAILED, f"currency select raised {type(error).__name__}")


def _click_account_radio(
    page, index: int, currency: str = "CLP", timeout_ms: int = 0
) -> _RadioPick:
    """Select the index-th account radio of `currency`; report how many it offers.

    CLP is unchanged since issue #57: the radios are counted after the settle
    pause and picked by position, through `#<id> label`. USD waits for the
    radios to render and keeps only the ones labelled "(USD)", then clicks the
    picked radio's own `label` child (its id changes between renders, so it is
    never looked up again). The USD option was there, so an account is
    expected: radios that never render, or none labelled "(USD)", are a
    failure (only a missing option means "no account").
    """
    labelled = currency in _ACCOUNT_LABEL_RES
    try:
        radios = page.locator(_ACCOUNT_RADIO_SELECTOR)
        if labelled:
            try:
                radios.first.wait_for(state="visible", timeout=timeout_ms)
            except Exception:
                # No traceback: a Playwright call log can quote a radio's
                # label, which carries the account number.
                logger.debug("BanChile: no account radio rendered")
                return _RadioPick(0, _STEP_FAILED, "no account radio rendered")
            labels = [radios.nth(i).inner_text() or "" for i in range(_visible_count(radios))]
            # Only the count is logged: a radio's label carries the account number.
            logger.debug("BanChile: %d account radio(s) rendered", len(labels))
            matching = matching_radio_indices(labels, currency)
            if not matching:
                return _RadioPick(
                    0,
                    _STEP_FAILED,
                    f"{len(labels)} account radio(s), none labelled ({currency})",
                )
            if index >= len(matching):
                return _RadioPick(len(matching), _STEP_OK)
            radios.nth(matching[index]).locator("label").first.click()
            page.wait_for_timeout(_DIALOG_SETTLE_MS)
            return _RadioPick(len(matching), _STEP_OK)

        count = _visible_count(radios)
        if not count:
            return _RadioPick(0, _STEP_FAILED, "no account radio rendered")
        if index >= count:
            return _RadioPick(count, _STEP_OK)
        radio = radios.nth(index)
        radio_id = radio.get_attribute("id")
        # The radio's own input is covered by its label, which is what the SPA
        # binds the click to.
        target = page.locator(f"#{radio_id} label").first if radio_id else radio
        target.click()
        page.wait_for_timeout(_DIALOG_SETTLE_MS)
        return _RadioPick(count, _STEP_OK)
    except Exception as error:
        # Type only, never the traceback: see "no account radio rendered" above.
        logger.debug("BanChile: account radio %d not usable (%s)", index, type(error).__name__)
        return _RadioPick(0, _STEP_FAILED, f"account radio raised {type(error).__name__}")


def _leave_movements_view(page) -> None:
    """Close whatever the dialog left open and return to the portal home.

    A drive can stop with the currency panel or the modal still open (no
    option for the currency, a failed step), and either would cover the next
    surface's first click. Escape closes the panel, then the modal; it is
    harmless when nothing is open, and bounded (`_press_escape`). Cheap on
    purpose: it runs after every checking attempt, and waiting for the dashboard is `_wait_for_dashboard`'s
    job, once, right before the card legs need it. Never raises: it runs in a
    `finally` and must not replace a successful read with an exception.
    """
    try:
        for _ in range(2):
            _press_escape(page)
            page.wait_for_timeout(_DIALOG_SETTLE_MS // 3)
    except Exception:
        logger.debug("BanChile: could not press Escape on the dialog", exc_info=True)
    try:
        _recover_to_home(page)
    except Exception:
        logger.debug("BanChile: could not return home after the dialog", exc_info=True)


_CHECKING_ROW_RE = dict(_PRODUCT_ROWS)["checking"]


def dashboard_rendered(text: str | None) -> bool:
    """True when `text` is the rendered "Mis Productos" dashboard.

    Its checking row is the signal (every customer here has the account, card
    or not), and the movements view must be gone: right after a hash-only
    return home the old view is still on screen, and its "SELECCIONAR OTRA
    CUENTA" cartola carries balance labels of its own.
    """
    if not text or _REOPEN_DIALOG_NAME_RE.search(text):
        return False
    return bool(_CHECKING_ROW_RE.search(text))


def _page_text(page) -> str:
    try:
        return _body_text(page)
    except Exception:
        return ""


def _wait_for_dashboard(page) -> None:
    """On the home route, wait (bounded) for the dashboard before clicking it.

    Going home from another view is a hash-only change: the URL changes at
    once and the dashboard renders afterwards, and a click on it while it
    still renders is lost (the unbilled leg then waited out its whole first
    attempt). When it had to be waited for, it also gets a moment to settle.
    Off the home route (the card legs after the first, already on the card
    page) this costs nothing.
    """
    if not (page.url or "").endswith("#/home"):
        return
    if dashboard_rendered(_page_text(page)):
        return
    deadline = time.monotonic() + _DASHBOARD_READY_MS / 1000
    while time.monotonic() < deadline:
        page.wait_for_timeout(_DASHBOARD_POLL_MS)
        if dashboard_rendered(_page_text(page)):
            page.wait_for_timeout(_DASHBOARD_SETTLE_MS)
            return
    logger.info("BanChile: the dashboard did not render in time; trying anyway")


def _drive_failed(
    currency: str, step: str, reason: str, index: int, attempt: int, accounts: int = 0
) -> _CartolaDrive:
    """Log which dialog step failed and why, and return the failed drive."""
    logger.info(
        "BanChile: %s cartola dialog failed at the %s step (account %d, attempt %d): %s",
        currency,
        step,
        index + 1,
        attempt + 1,
        reason,
    )
    return _CartolaDrive(accounts=accounts)


def _open_cartola(
    page,
    index: int,
    timeout_ms: int,
    currency: str = "CLP",
    attempt: int = 0,
    read_accounts=frozenset(),
) -> _CartolaDrive:
    """Drive the account dialog for `currency`'s account `index`; capture its cartola.

    Each drive routes to the movements view and opens the dialog, by itself
    on a first drive or through "SELECCIONAR OTRA CUENTA" once the SPA
    remembers an account (`_open_dialog`); a re-drive that fails simply ends
    the loop with whatever was already read. The steps are route, dialog open,
    currency select, account radio, accept and cartola wait; a failure in any
    of them is logged at INFO naming the step (an unexpected exception's
    traceback goes to WARNING, `log_unexpected`; the account radio's never
    does, since its labels carry account numbers). A currency with no option
    in the list comes back as `no_account`, which is a reading and not a
    failure.

    The capture is emptied right before Aceptar and every payload after it is
    checked (`cartola_mismatch`): a remembered account's automatic fetch must
    never be read as the chosen account's cartola.
    """
    _recover_to_home(page)
    if not _ensure_on_portal(page):
        return _drive_failed(currency, "route", "not on the portal", index, attempt)
    with _JsonCapture(page, _CARTOLA_FRAGMENT) as capture:
        try:
            _route_to(page, _MOVIMIENTOS_ROUTE)
        except Exception as error:
            log_unexpected(logger, _INSTITUTION, "the route to the movements view", error)
            return _drive_failed(
                currency, "route", f"routing raised {type(error).__name__}", index, attempt
            )

        opened = _open_dialog(page, capture, timeout_ms)
        if opened.status != _STEP_OK:
            return _drive_failed(currency, "dialog open", opened.reason, index, attempt)

        selected = _select_currency(page, currency, timeout_ms)
        if selected.status == _STEP_ABSENT and currency != "CLP":
            logger.info("BanChile: no %s checking account (%s)", currency, selected.reason)
            return _CartolaDrive(no_account=True)
        if selected.status != _STEP_OK:
            return _drive_failed(currency, "currency select", selected.reason, index, attempt)

        pick = _click_account_radio(page, index, currency, timeout_ms)
        if pick.status != _STEP_OK:
            return _drive_failed(currency, "account radio", pick.reason, index, attempt)
        if index >= pick.count:
            # Past the last account: the loop is done, nothing failed.
            return _CartolaDrive(accounts=pick.count)

        # A cartola the SPA fetched by itself (the remembered account's) may
        # still be on its way; let it land before the capture is emptied, so
        # it can never be taken for the one Aceptar asks for.
        if not _wait_until(page, lambda: not capture.in_flight(), _IN_FLIGHT_WAIT_MS):
            logger.debug("BanChile: a cartola is still in flight; clearing anyway")
        capture.clear()
        if not _click_first(page, [_MODAL_ACCEPT_SELECTOR], timeout=timeout_ms):
            return _drive_failed(
                currency, "accept", "Aceptar not clickable", index, attempt, pick.count
            )
        payload, reason = _wait_for_cartola(page, capture, timeout_ms, currency, read_accounts)
        if payload is None:
            failed = _drive_failed(currency, "cartola wait", reason, index, attempt, pick.count)
            return replace(failed, repeated_account=reason == _STALE_ACCOUNT)
        return _CartolaDrive(payload=payload, accounts=pick.count)


def _operation_ids_for(page, raw_movements: list, budget: int) -> tuple[list[str | None], int]:
    """The operation id of each raw movement: inline first, then the XHR.

    The extra call only fires for movements whose `detalleGlosa` is empty (the
    others answer 501), the calls are spaced, and the total is bounded. A 501, a
    503 or an unparseable body all mean "no id this run": the movement falls
    back to its fingerprint key and is adopted onto its operation id by the
    writer once one appears. Returns the ids alongside what is left of the
    budget, so reading a second account cannot restart it.
    """
    ids: list[str | None] = []
    remaining = budget
    for raw in raw_movements:
        if not isinstance(raw, dict):
            ids.append(None)
            continue
        inline = operation_id_from_glosa(raw.get("detalleGlosa"))
        if inline is not None:
            ids.append(inline)
            continue
        if remaining <= 0 or not needs_detail_glosa(raw):
            ids.append(None)
            continue
        remaining -= 1
        url = f"https://{_PORTAL_HOST}{_DETALLE_GLOSA_PATH}"
        status, payload = _post_json(page, url, detail_glosa_body(raw))
        ids.append(operation_id_from_detail(payload) if status == 200 else None)
        if status == 0:
            # No answer at all (a timeout or a dead page): every further call
            # would wait out its own timeout too, so stop the lookups here.
            logger.debug("BanChile: detalle-glosa got no answer; skipping the rest")
            remaining = 0
        try:
            page.wait_for_timeout(_GLOSA_PAUSE_MS)
        except Exception:
            pass
    return ids, remaining


def _movements_from_cartola(
    page, payload: dict, budget: int, currency: str = "CLP"
) -> tuple[list[BanChileMovement], int]:
    """Shape one `getCartola` payload into movements, ids fetched as needed."""
    raw_movements = payload.get("movimientos")
    if not isinstance(raw_movements, list) or not raw_movements:
        return [], budget
    if cartola_has_more_pages(payload):
        logger.warning(
            "BanChile: the cartola reports more pages than we can read "
            "(getCartola paging is not implemented; issue #57)"
        )
    ids, remaining = _operation_ids_for(page, raw_movements, budget)
    movements = []
    for raw, operation_id in zip(raw_movements, ids, strict=False):
        movement = parse_cartola_movement(raw, operation_id, currency)
        if movement is not None:
            movements.append(movement)
    if currency != "CLP":
        # One line per cartola, no figures: these keys rest on the id alone.
        no_saldo = sum(1 for m in movements if not m.fingerprint[1])
        if no_saldo:
            logger.warning(
                "BanChile: %d %s cartola row(s) have no parseable saldo; their "
                "fallback key rests on the composite id alone",
                no_saldo,
                currency,
            )
    with_id = sum(1 for m in movements if m.operation_id)
    logger.info(
        "BanChile: %d %s checking movements (%d with an operation id)",
        len(movements),
        currency,
        with_id,
    )
    return movements, remaining


def _read_checking_movements(
    page, attempt: int, currency: str = "CLP"
) -> list[BanChileMovement] | None:
    """Read every `currency` checking account's cartola (one attempt).

    The dialog lists one radio per account of the chosen currency, and this
    customer holds both a CLP and a USD one, so the currency is picked
    explicitly first. Accounts are read one dialog drive each, reopening the
    dialog per index ("SELECCIONAR OTRA CUENTA"), and the results deduped. A
    re-drive that lands back on an account already read is reported and stops
    the loop: silently deduping it away would hide the fact that the other
    account's movements were never read.

    Returns None when the first drive never produced a cartola (the surface
    failed and is worth retrying); a list, possibly empty, once one did. A
    currency the customer holds no account in is an empty list too, so a
    customer without a USD account never sees a `partial` run for it.
    """
    try:
        return _read_checking_accounts(page, attempt, currency)
    finally:
        # Whatever happened, leave no overlay behind for the next surface.
        _leave_movements_view(page)


def _read_checking_accounts(page, attempt: int, currency: str) -> list[BanChileMovement] | None:
    """`_read_checking_movements`' account loop, before the page is cleaned up."""
    budget = _budget(_RENDER_TIMEOUTS_MS, attempt)
    collected: list[BanChileMovement] = []
    seen_accounts: set[str] = set()
    glosa_calls_left = _MAX_GLOSA_CALLS
    accounts = 1
    index = 0
    while index < min(accounts, _MAX_CHECKING_ACCOUNTS):
        drive = _open_cartola(
            page, index, budget, currency, attempt, frozenset(seen_accounts - {""})
        )
        if drive.no_account:
            if index == 0:
                return []
            break
        if drive.accounts:
            accounts = drive.accounts
        payload = drive.payload
        if payload is None:
            if drive.repeated_account:
                logger.warning(
                    "BanChile: the account dialog re-opened an account already "
                    "read at radio %d of %d; stopping (the remaining accounts' "
                    "movements were not read)",
                    index + 1,
                    accounts,
                )
            if index == 0:
                return None
            break
        seen_accounts.add(cartola_account_number(payload))
        movements, glosa_calls_left = _movements_from_cartola(
            page, payload, glosa_calls_left, currency
        )
        collected.extend(movements)
        index += 1
    return dedupe_movements(collected)


def _read_usd_checking_movements(page, attempt: int) -> list[BanChileMovement] | None:
    """The USD checking cartola: the same dialog drive with USD picked.

    A surface of its own, so a failure here never costs the CLP cartola. Its
    request and response matched the CLP ones in shape on the one live session
    that reached it, but that account had no movements, so the row shape is
    pending live verification (issue #82); an empty `movimientos` is a normal
    reading, and so is a customer with no USD account at all.
    """
    return _read_checking_movements(page, attempt, currency="USD")


# --- Credit card: the unbilled and billed legs --------------------------------


def _open_card_area(page, attempt: int) -> bool:
    """Click the dashboard's card shortcut, fenced against leaving the portal.

    Reuses banchile_web's `_CARD_LINK_SELECTORS`: the dashboard is littered with
    marketing "Tarjeta de Crédito" links pointing at the public site, so only
    the "SALDOS Y MOV.TARJETAS" shortcut is safe to click. The dashboard is
    waited for first (`_wait_for_dashboard`).
    """
    if not _ensure_on_portal(page):
        return False
    _wait_for_dashboard(page)
    if not _click_first(
        page, _CARD_LINK_SELECTORS, timeout=_budget(_CARD_LINK_TIMEOUTS_MS, attempt)
    ):
        logger.info("BanChile: card shortcut not found (attempt %d)", attempt + 1)
        return False
    if not _on_portal(page):
        logger.warning("BanChile: card shortcut left the portal; recovering")
        _ensure_on_portal(page)
        return False
    return True


def _read_card_unbilled(page, attempt: int) -> list[BanChileMovement] | None:
    """Capture the unbilled movements the card page loads (one attempt).

    Nothing is composed here: opening the card page makes the SPA fetch
    `movimientos-no-facturados` itself, and its sibling `detalle-glosa` answered
    501 for every row observed, so there is no per-row call worth making.

    Returns None when the page never loaded (worth retrying) and a list once it
    did: a card with no unbilled charges, right after the statement is paid, is
    a legitimate empty reading, not a failure.
    """
    budget = _budget(_RENDER_TIMEOUTS_MS, attempt)
    with _JsonCapture(page, _UNBILLED_FRAGMENT) as capture:
        if not _open_card_area(page, attempt):
            return None
        payload = _wait_for_payload(page, capture, budget)
    if payload is None:
        logger.info("BanChile: unbilled card movements did not load (attempt %d)", attempt + 1)
        return None
    movements = parse_unbilled_movements(payload)
    logger.info("BanChile: %d unbilled card movements", len(movements))
    return movements


def _replay_statement(page, request: dict, fecha: str) -> dict | None:
    """Re-issue the SPA's own `resumen-por-fecha` call for another period."""
    body = dict(request.get("body") or {})
    if not body:
        return None
    body["fechaFacturacion"] = fecha
    status, payload = _post_json(page, request["url"], body)
    if status != 200:
        logger.info("BanChile: statement %s answered %s; skipped", fecha, status)
        return None
    return payload


def _read_billed_leg(
    page,
    attempt: int,
    fragment: str,
    parse: Callable,
    dates_of: Callable,
    label: str,
    currency: str,
) -> BilledLegRead | None:
    """Read one currency's newest statements (one attempt).

    The SPA loads the most recent statement itself when the facturados tab
    opens (both currencies' at once, with identical request bodies); older
    periods are read by replaying that same request with a different
    `fechaFacturacion`, taken from `fechas-facturacion`. Every statement read
    is then parsed oldest first (`billed_leg_from_statements`).

    Returns None when the statement never loaded (worth retrying) and a
    `BilledLegRead` once it did, whose movements may legitimately be empty.
    """
    budget = _budget(_RENDER_TIMEOUTS_MS, attempt)
    with _JsonCapture(page, _FECHAS_FACTURACION_FRAGMENT) as fechas_capture:
        with _JsonCapture(page, fragment) as billed_capture:
            if not _open_card_area(page, attempt):
                return None
            try:
                _route_to(page, _BILLED_ROUTE)
            except Exception as exc:
                log_unexpected(logger, _INSTITUTION, "the route to the billed tab", exc)
                return None
            payload = _wait_for_payload(page, billed_capture, budget)
            if payload is None:
                logger.info("BanChile: %s did not load (attempt %d)", label, attempt + 1)
                return None
            requests = list(billed_capture.requests)
            fechas_payloads = list(fechas_capture.payloads)

        loaded = _text((requests[-1]["body"] if requests else {}).get("fechaFacturacion"))
        statements = [(loaded, payload)]
        missing = 0

        dates = dates_of(fechas_payloads[-1] if fechas_payloads else None, billed_statement_count())
        for fecha in dates:
            if not fecha or fecha == loaded:
                continue
            older = _replay_statement(page, requests[-1], fecha) if requests else None
            if older is None:
                missing += 1
            else:
                statements.append((fecha, older))

    read = billed_leg_from_statements(statements, parse, currency, missing)
    logger.info(
        "BanChile: %d %s (%s)",
        len(read.movements),
        label,
        "statement summary read" if read.statement else "no statement summary",
    )
    return read


def _read_card_billed(page, attempt: int) -> BilledLegRead | None:
    """The national (CLP) statements' billed movements and summary (one attempt)."""
    return _read_billed_leg(
        page,
        attempt,
        _BILLED_FRAGMENT,
        parse_billed_movements,
        statement_dates,
        "billed card movements",
        "CLP",
    )


def _read_card_billed_usd(page, attempt: int) -> BilledLegRead | None:
    """The international (USD) statements' billed movements and summary (one attempt).

    The same statements as the national leg (`listaInternacional` mirrors
    `listaNacional`), read from the SPA's own `internacional` call and its
    replays. It is a surface of its own, so a failure here never costs the
    national leg.
    """
    return _read_billed_leg(
        page,
        attempt,
        _BILLED_USD_FRAGMENT,
        parse_international_billed_movements,
        international_statement_dates,
        "billed USD card movements",
        "USD",
    )


# Surface label -> per-attempt reader, in read order. The labels feed
# `BanChileSessionResult.failed_surfaces` and become run warnings.
_MOVEMENT_READERS: list[tuple[str, Callable]] = [
    ("movimientos", _read_checking_movements),
    ("movimientos USD", _read_usd_checking_movements),
    ("tarjeta no facturados", _read_card_unbilled),
    ("tarjeta facturados", _read_card_billed),
    ("tarjeta facturados USD", _read_card_billed_usd),
]
# The CLP card legs: when both loaded, every CLP card row of the statements the
# national leg read (and of the unbilled window after them) is in the scrape,
# which is what makes the date+amount cleanup match safe for those statements.
CLP_CARD_SURFACES = ("tarjeta no facturados", "tarjeta facturados")


def read_movement_surfaces(
    page, deadline: float | None = None
) -> tuple[list[BanChileMovement], tuple[str, ...], list[BanChileStatement]]:
    """Read every movements surface off an authenticated page, with retries.

    This is the seam the tests drive with a fake page. Each surface goes through
    banchile_web's bounded-retry machinery and is non-fatal: one that never
    loaded is reported, not raised, so a drift in the card markup cannot cost
    the checking movements. A surface that loaded and held nothing is NOT a
    failure (`allow_empty`), so a quiet card can't leave every run `partial`.

    The reads stop at `deadline` (the session's, from `read_session`; a fresh
    `_read_deadline()` when called alone): a surface mid-retries stops after
    its current attempt, the ones not yet started are skipped with one
    warning, and both are reported failed, so a portal that stops rendering
    ends the run in minutes with whatever was already read.

    A charge the scrape saw on both card legs at once is collapsed onto its
    billed row before returning (`drop_unbilled_duplicates`). The statement
    legs also hand back their newest statement summary (`BilledLegRead`),
    returned third, one per leg that had one.
    """
    if deadline is None:
        deadline = _read_deadline()
    movements: list[BanChileMovement] = []
    failed: list[str] = []
    statements: list[BanChileStatement] = []
    for position, (surface, read) in enumerate(_MOVEMENT_READERS):
        if _deadline_passed(deadline):
            skipped = [label for label, _ in _MOVEMENT_READERS[position:]]
            _skip_surfaces(skipped)
            failed.extend(skipped)
            break
        found = _read_surface_with_retries(page, surface, read, allow_empty=True, deadline=deadline)
        if found is None:
            failed.append(surface)
        elif isinstance(found, BilledLegRead):
            movements.extend(found.movements)
            if found.statement is not None:
                statements.append(found.statement)
        else:
            movements.extend(found)
    return (
        drop_unbilled_duplicates(dedupe_movements(movements)),
        tuple(failed),
        statements,
    )


# --- The shared session -------------------------------------------------------


def read_session(page) -> BanChileSessionResult:
    """Every read of one authenticated page: products, the rate, movements.

    Products run first so the heavier movements read (a dialog drive plus one
    call per movement without an inline glosa) can never cost the balances,
    which is the leg the dashboard depends on every day. The USD card rate
    (two fetches, no navigation) goes between them, so it prices the balances
    read in the same session. This is the seam the session tests drive.

    All three share one read budget (`_read_deadline`), started here, right
    after login, so a portal that stops rendering partway ends the run in
    minutes: what was read is kept and the rest is reported failed.
    """
    deadline = _read_deadline()
    balances = _read_all_surfaces(page, deadline)
    rates, rate_failed = read_exchange_rate_surface(page, deadline)
    movements, movement_failed, statements = read_movement_surfaces(page, deadline)
    return BanChileSessionResult(
        products=balances.products,
        movements=movements,
        failed_surfaces=balances.failed_surfaces + rate_failed + movement_failed,
        exchange_rates=rates,
        statements=statements,
    )


def _session_sync(rut: str, password: str, headless: bool) -> BanChileSessionResult:
    """One login, every read (issue #28); see `read_session` for the order.

    Failures are diagnosed by banchile_web's `_browser` (launch) and
    `_authenticated_session` (login and these reads, snapshot included).
    """
    _refuse_a_certain_login()
    with _browser(headless) as browser, _authenticated_session(browser, rut, password) as page:
        _dismiss_popup(page)
        return read_session(page)


async def fetch_session(rut: str, password: str, *, headless: bool = True) -> BanChileSessionResult:
    """Log into Banco de Chile once and read its products, rate and movements.

    Runs the synchronous Playwright flow in a thread executor so it doesn't
    block the scheduler's event loop, mirroring `banchile_web.fetch_balances`.
    """
    loop = asyncio.get_event_loop()
    return await loop.run_in_executor(None, _session_sync, rut, password, headless)
