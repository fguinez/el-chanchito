"""Tests for the per-kind payload models, unions, and ingest envelopes."""

import json
import re
from datetime import UTC, date, datetime
from decimal import Decimal
from pathlib import Path

import pytest
from pydantic import TypeAdapter, ValidationError

from product_model import (
    PRODUCT_FAMILIES,
    PRODUCT_KINDS,
    REGISTRY,
    CreditCardAttributes,
    CreditCardMetrics,
    DailyPrice,
    InvestmentAttributes,
    InvestmentMetrics,
    ProductMetrics,
    ProductRef,
    SavingsMetrics,
    ScrapedExchangeRate,
    ScrapedPriceHistory,
    ScrapedProduct,
    ScrapedTransaction,
    StockAttributes,
    StockMetrics,
    TermDepositAttributes,
    TransactionLocation,
    WalletMetrics,
)

METRICS_ADAPTER = TypeAdapter(ProductMetrics)

VALID_ATTRIBUTES: dict[str, dict] = {
    "checking": {"account_number": "00-123-45678-90"},
    "savings": {"account_number": "12345678"},
    "vista": {},
    "wallet": {},
    "term_deposit": {
        "issue_date": "2026-01-15",
        "maturity_date": "2026-07-15",
        "term_days": 181,
        "interest_rate_pct": 0.45,
        "deposit_type": "Renovable",
        "principal": 1_000_000,
        "maturity_value": 1_027_000,
    },
    "credit_card": {
        "last4": "0000",
        "brand": "Visa Signature",
        "statement_day": 23,
        "due_day": 5,
    },
    "debit_card": {"last4": "1111", "brand": "Visa"},
    "prepaid_card": {"last4": "2222"},
    "line_of_credit": {"interest_rate_pct": 26.5},
    "loan": {
        "original_principal": 5_000_000,
        "interest_rate_pct": 18.9,
        "installments_total": 24,
        "opened_date": "2025-03-01",
        "due_day": 5,
    },
    "mortgage": {"original_principal": 80_000_000, "installments_total": 300},
    "investment": {"portfolio": "Risky Norris", "risk_profile": "Arriesgado"},
    "stock": {"ticker": "ACME", "tags": ["Tecnología"]},
    "crypto": {},
    "other": {"note": "Caja fuerte"},
}

VALID_METRICS: dict[str, dict] = {
    "checking": {"balance": 1_234_567, "accounting_balance": 1_240_000},
    "savings": {"balance": 4_141_851},
    "vista": {"balance": 50_000},
    "wallet": {"balance": 3_226_170},
    "term_deposit": {"balance": 1_012_345},
    "credit_card": {"available": 3_600_000, "limit": 4_000_000, "owed": 400_000},
    "debit_card": {},
    "prepaid_card": {"balance": 20_000},
    "line_of_credit": {"available": 1_950_000, "limit": 2_000_000, "owed": 50_000},
    "loan": {"owed": 1_400_000, "installments_paid": 6},
    "mortgage": {"owed": 78_000_000, "next_payment_amount": 450_000},
    "investment": {"nav": 15_705_644.0, "deposited": 14_000_000.0, "profit": 1_705_644.0},
    "stock": {"nav": 1234.56, "units": 2.5, "unit_price": 493.824},
    "crypto": {"units": 0.0421, "frozen": 0.001},
    "other": {"balance": 10_000},
}

EXPECTED_HEADLINE: dict[str, float | None] = {
    "checking": 1_234_567,
    "savings": 4_141_851,
    "vista": 50_000,
    "wallet": 3_226_170,
    "term_deposit": 1_012_345,
    "credit_card": 3_600_000,
    "debit_card": None,
    "prepaid_card": 20_000,
    "line_of_credit": 1_950_000,
    "loan": 1_400_000,
    "mortgage": 78_000_000,
    "investment": 15_705_644.0,
    "stock": 1234.56,
    "crypto": 0.0421,
    "other": 10_000,
}


@pytest.mark.parametrize("kind", PRODUCT_KINDS)
def test_registry_covers_kind(kind):
    """Every kind has a spec whose payload classes carry its discriminator."""
    spec = REGISTRY[kind]

    assert spec.kind == kind
    assert spec.label_es
    assert spec.family in PRODUCT_FAMILIES
    assert spec.attributes_cls.model_fields["kind"].default == kind
    assert spec.metrics_cls.model_fields["kind"].default == kind


@pytest.mark.parametrize("kind", PRODUCT_KINDS)
def test_attributes_valid_payload_accepted(kind):
    """Each kind's attributes class accepts its documented payload."""
    payload = {"kind": kind, **VALID_ATTRIBUTES[kind]}

    attributes = REGISTRY[kind].attributes_cls.model_validate(payload)

    assert attributes.model_dump()["kind"] == kind


@pytest.mark.parametrize("kind", PRODUCT_KINDS)
def test_metrics_valid_payload_accepted(kind):
    """Each kind's metrics class accepts its documented payload."""
    payload = {"kind": kind, **VALID_METRICS[kind]}

    metrics = REGISTRY[kind].metrics_cls.model_validate(payload)

    assert metrics.model_dump()["kind"] == kind


@pytest.mark.parametrize("kind", PRODUCT_KINDS)
def test_attributes_extra_field_rejected(kind):
    """extra="forbid" rejects fields outside the kind's attribute set."""
    payload = {"kind": kind, **VALID_ATTRIBUTES[kind], "unexpected": 1}

    with pytest.raises(ValidationError):
        REGISTRY[kind].attributes_cls.model_validate(payload)


@pytest.mark.parametrize("kind", PRODUCT_KINDS)
def test_metrics_extra_field_rejected(kind):
    """extra="forbid" rejects fields outside the kind's metric set."""
    payload = {"kind": kind, **VALID_METRICS[kind], "unexpected": 1}

    with pytest.raises(ValidationError):
        REGISTRY[kind].metrics_cls.model_validate(payload)


@pytest.mark.parametrize("kind", PRODUCT_KINDS)
def test_union_rejects_wrong_kind_discriminator(kind):
    """A payload routed to the wrong family fails the discriminated union."""
    wrong_kind = "crypto" if kind == "debit_card" else "debit_card"
    payload = {"kind": wrong_kind, **VALID_METRICS[kind]}

    with pytest.raises(ValidationError):
        METRICS_ADAPTER.validate_python(payload)


@pytest.mark.parametrize("kind", PRODUCT_KINDS)
def test_headline_promotes_the_right_field(kind):
    """headline() returns the field the writer stores as current_balance."""
    metrics = METRICS_ADAPTER.validate_python({"kind": kind, **VALID_METRICS[kind]})

    assert metrics.headline() == EXPECTED_HEADLINE[kind]


def test_date_round_trips_through_json_dump():
    """Dates survive model_dump(mode="json") + model_validate unchanged."""
    original = TermDepositAttributes(issue_date=date(2026, 1, 15), maturity_date=date(2026, 7, 15))

    dumped = original.model_dump(mode="json")
    restored = TermDepositAttributes.model_validate(dumped)

    assert dumped["maturity_date"] == "2026-07-15"
    assert restored == original


def test_wallet_balance_keeps_cents():
    """A USD wallet keeps its cents; CLP wallets keep sending whole pesos."""
    usd = METRICS_ADAPTER.validate_python({"kind": "wallet", "balance": 1234.56})
    clp = METRICS_ADAPTER.validate_python({"kind": "wallet", "balance": 999_999})

    assert usd.headline() == 1234.56
    assert clp.headline() == 999_999


@pytest.mark.parametrize(
    ("kind", "gain_field"),
    [("wallet", "profit_12m"), ("savings", "profit")],
)
def test_yielding_balances_carry_a_rate_and_a_gain(kind, gain_field):
    """Wallets take a 12-month gain, savings an accumulated one; all optional."""
    full = METRICS_ADAPTER.validate_python(
        {"kind": kind, "balance": 1_000_000, "annual_rate_pct": 4.5, gain_field: 999_999}
    )
    bare = METRICS_ADAPTER.validate_python({"kind": kind, "balance": 1_000_000})
    assert isinstance(full, WalletMetrics | SavingsMetrics)
    assert isinstance(bare, WalletMetrics | SavingsMetrics)

    assert (full.annual_rate_pct, getattr(full, gain_field)) == (4.5, 999_999)
    assert (bare.annual_rate_pct, getattr(bare, gain_field)) == (None, None)
    assert full.headline() == 1_000_000


@pytest.mark.parametrize(
    ("kind", "field"),
    [("wallet", "profit"), ("savings", "profit_12m")],
)
def test_each_yielding_kind_takes_only_its_own_gain(kind, field):
    """A wallet reports a 12-month gain, a pot an accumulated one; never swapped."""
    with pytest.raises(ValidationError):
        METRICS_ADAPTER.validate_python({"kind": kind, "balance": 1_000_000, field: 999_999})


@pytest.mark.parametrize(
    ("kind", "field", "denomination"),
    [
        ("wallet", "annual_rate_pct", "percent"),
        ("wallet", "profit_12m", "currency"),
        ("savings", "annual_rate_pct", "percent"),
        ("savings", "profit", "currency"),
    ],
)
def test_yield_fields_carry_their_denomination(kind, field, denomination):
    """The rate is a percent number and a gain an amount in the product currency."""
    properties = REGISTRY[kind].metrics_cls.model_json_schema()["properties"]

    assert properties[field]["denomination"] == denomination


@pytest.mark.parametrize("kind", ["checking", "vista"])
def test_other_bank_accounts_do_not_take_yield_fields(kind):
    """The yield fields are scoped to wallets and savings, not every account."""
    with pytest.raises(ValidationError):
        METRICS_ADAPTER.validate_python(
            {"kind": kind, "balance": 1_000_000, "annual_rate_pct": 4.5}
        )


def test_stock_metrics_carry_a_position():
    """The per-unit fields ride along with nav; the quote time round-trips."""
    metrics = StockMetrics(
        nav=250.0,
        deposited=250.0,
        profit=0.0,
        units=2.5,
        unit_price=100.0,
        average_cost=104.0,
        unrealized_profit=-10.0,
        unrealized_profit_pct=-3.85,
        realized_profit=10.0,
        dividends=1.5,
        unit_price_as_of=datetime(2026, 1, 2, 15, 4, 5, tzinfo=UTC),
    )

    dumped = metrics.model_dump(mode="json", exclude_none=True)
    restored = StockMetrics.model_validate(dumped)

    assert metrics.headline() == 250.0
    assert dumped["unit_price_as_of"] == "2026-01-02T15:04:05Z"
    assert restored == metrics


@pytest.mark.parametrize(
    "field",
    [
        "units",
        "unit_price",
        "average_cost",
        "unrealized_profit",
        "unrealized_profit_pct",
        "realized_profit",
        "dividends",
        "unit_price_as_of",
    ],
)
def test_investment_metrics_reject_the_per_unit_fields(field):
    """Units, prices and costs live on stock metrics only."""
    with pytest.raises(ValidationError):
        InvestmentMetrics.model_validate({"nav": 1234.56, field: 1.0})


@pytest.mark.parametrize("field", ["ticker", "description", "tags"])
def test_investment_attributes_reject_the_security_fields(field):
    """A security's identity lives on stock attributes only."""
    with pytest.raises(ValidationError):
        InvestmentAttributes.model_validate({field: "ACME"})


def test_stock_attributes_carry_a_ticker_and_tags():
    """Stock identity: ticker, description and a list of labels."""
    attributes = StockAttributes(
        ticker="ACME",
        description="Empresa sintetica de prueba.",
        tags=["Tecnología", "Estados Unidos"],
    )

    dumped = attributes.model_dump(mode="json", exclude_none=True)

    assert dumped == {
        "kind": "stock",
        "ticker": "ACME",
        "description": "Empresa sintetica de prueba.",
        "tags": ["Tecnología", "Estados Unidos"],
    }


def test_scraped_product_envelope_discriminates_payloads():
    """The ingest envelope routes raw attribute/metric dicts by kind."""
    product = ScrapedProduct.model_validate(
        {
            "institution": "banchile",
            "kind": "credit_card",
            "attributes": {"kind": "credit_card", "last4": "0000"},
            "metrics": {"kind": "credit_card", "available": 3_600_000, "limit": 4_000_000},
        }
    )

    assert isinstance(product.attributes, CreditCardAttributes)
    assert product.metrics is not None
    assert product.metrics.headline() == 3_600_000
    assert product.currency == "CLP"
    assert product.external_ref is None


def test_scraped_product_rejects_mismatched_attributes_kind():
    """An attributes payload of a different kind fails the envelope."""
    with pytest.raises(
        ValidationError,
        match=r"attributes\.kind 'crypto' does not match product kind 'checking'",
    ):
        ScrapedProduct.model_validate(
            {
                "institution": "banchile",
                "kind": "checking",
                "attributes": {"kind": "crypto"},
            }
        )


def test_scraped_product_rejects_mismatched_metrics_kind():
    """A metrics payload of a different kind fails the envelope."""
    with pytest.raises(
        ValidationError,
        match=r"metrics\.kind 'wallet' does not match product kind 'checking'",
    ):
        ScrapedProduct.model_validate(
            {
                "institution": "banchile",
                "kind": "checking",
                "metrics": {"kind": "wallet", "balance": 1_000},
            }
        )


def test_scraped_product_accepts_matching_payload_kinds():
    """Payloads whose discriminators agree with the envelope kind validate."""
    product = ScrapedProduct.model_validate(
        {
            "institution": "banchile",
            "kind": "checking",
            "attributes": {"kind": "checking", "account_number": "00-123-45678-90"},
            "metrics": {"kind": "checking", "balance": 1_000},
        }
    )

    assert product.attributes is not None
    assert product.metrics is not None
    assert product.attributes.kind == "checking"
    assert product.metrics.kind == "checking"


def test_scraped_transaction_mirrors_the_scraper_dataclass():
    """Field names and defaults match the base.py dataclass for drop-in use."""
    txn = ScrapedTransaction(
        institution="mach",
        product_kind="wallet",
        description="Café",
        amount=-4_500,
        transaction_date=date(2026, 7, 15),
        external_id="mach-1",
    )

    assert txn.currency == "CLP"
    assert txn.category_hint is None
    assert txn.scheduled_month is None
    # Most sources report a single date; a NULL posting date is unremarkable.
    assert txn.accounting_date is None
    # Without a ref it lands on the singleton product, as it always has.
    assert txn.product_external_ref is None
    assert txn.internal_transfer is False
    # A source that says nothing about billing leaves both unreported.
    assert txn.billing_status is None
    assert txn.statement_date is None


def _stock_txn(**fields) -> ScrapedTransaction:
    """A synthetic stock purchase on a per-holding product; `fields` override."""
    values = {
        "institution": "fintual",
        "product_kind": "stock",
        "description": "Compra ACME",
        "amount": "1234.56",
        "transaction_date": date(2026, 1, 2),
        "external_id": "fintual_stock_buy_1001",
        "currency": "USD",
    }
    values.update(fields)
    return ScrapedTransaction.model_validate(values)


class TestTransactionProductRef:
    """A transaction may name its product by external_ref (lookup only)."""

    def test_a_ref_and_the_internal_flag_are_carried(self):
        txn = _stock_txn(product_external_ref="stock:1001", internal_transfer=True)

        assert txn.product_external_ref == "stock:1001"
        assert txn.internal_transfer is True

    def test_an_empty_ref_is_rejected(self):
        """An empty string is not None: it would name a product that can't exist."""
        with pytest.raises(ValidationError):
            _stock_txn(product_external_ref="")

    def test_the_json_schema_describes_both_fields(self):
        props = ScrapedTransaction.model_json_schema()["properties"]

        assert {"type": "string", "minLength": 1} in props["product_external_ref"]["anyOf"]
        assert props["internal_transfer"]["type"] == "boolean"
        assert props["internal_transfer"]["default"] is False


def test_transaction_keeps_a_separate_posting_date():
    """A source that reports both dates records both (BanChile, V019).

    `transaction_date` is when the movement occurred; `accounting_date` is when
    the institution posted it. Neither is ever part of a dedup key.
    """
    txn = ScrapedTransaction(
        institution="banchile",
        product_kind="checking",
        description="TRANSFERENCIA DE TERCERO",
        amount=1_000_000,
        transaction_date=date(2026, 8, 21),
        accounting_date=date(2026, 8, 24),
        external_id="bch_op_12345678901",
    )

    assert txn.transaction_date == date(2026, 8, 21)
    assert txn.accounting_date == date(2026, 8, 24)


def _usd_txn(amount, currency="USD") -> ScrapedTransaction:
    """A synthetic card movement; only the amount (and currency) varies."""
    return ScrapedTransaction(
        institution="banchile",
        product_kind="credit_card",
        description="COMPRA SINTETICA USD",
        amount=amount,
        transaction_date=date(2026, 8, 21),
        external_id="bch_ref_00000000000",
        currency=currency,
    )


class TestTransactionAmount:
    """`amount` is a Decimal that fits NUMERIC(18, 2) (issue #79)."""

    def test_an_integer_validates_to_the_exact_decimal(self):
        """CLP producers keep sending ints; nothing about them changes."""
        amount = _usd_txn(-999_999, currency="CLP").amount

        assert isinstance(amount, Decimal)
        assert amount == Decimal("-999999") == -999_999
        assert str(amount) == "-999999"
        assert hash(amount) == hash(-999_999)

    @pytest.mark.parametrize("raw", ["-1234.56", -1234.56, Decimal("-1234.56")])
    def test_cents_are_kept(self, raw):
        """USD 1.234,56 keeps its cents whether it arrives as str, float or Decimal."""
        assert _usd_txn(raw).amount == Decimal("-1234.56")

    @pytest.mark.parametrize(
        "raw",
        [
            "1234.567",  # a third decimal does not fit the column
            0.1 + 0.2,  # float noise is rejected, never silently rounded
            10**16,  # 17 integer digits
            "NaN",
            float("inf"),
            True,
        ],
        ids=["three-decimals", "float-noise", "too-large", "nan", "inf", "bool"],
    )
    def test_amounts_the_column_cannot_hold_are_rejected(self, raw):
        with pytest.raises(ValidationError):
            _usd_txn(raw)

    def test_the_json_schema_describes_both_wire_forms(self):
        prop = ScrapedTransaction.model_json_schema()["properties"]["amount"]

        assert {"type": "number"} in prop["anyOf"]
        (string_form,) = [m for m in prop["anyOf"] if m.get("type") == "string"]
        assert string_form["pattern"] == r"^-?\d{1,16}(\.\d{1,2})?$"

    @pytest.mark.parametrize("raw", ["-12.5", -12.5, Decimal("-0.5")])
    def test_a_clp_fraction_is_rejected_not_rounded(self, raw):
        with pytest.raises(ValidationError, match="must be whole"):
            _usd_txn(raw, currency="CLP")

    @pytest.mark.parametrize(
        "raw, canonical",
        [
            (-999_999, "-999999"),
            (Decimal("-999999.00"), "-999999"),
            (Decimal("1E+6"), "1000000"),
        ],
    )
    def test_clp_is_canonical_whole_units(self, raw, canonical):
        assert str(_usd_txn(raw, currency="CLP").amount) == canonical

    @pytest.mark.parametrize(
        "raw, canonical",
        [
            (-12, "-12.00"),
            ("-1234.5", "-1234.50"),
            (-1234.56, "-1234.56"),
            (Decimal("1.2E+3"), "1200.00"),
            (Decimal("-0.1E-1"), "-0.01"),
        ],
    )
    def test_other_currencies_are_canonical_cents(self, raw, canonical):
        amount = _usd_txn(raw).amount

        assert str(amount) == canonical
        assert re.fullmatch(r"^-?\d{1,16}(\.\d{1,2})?$", str(amount))

    @pytest.mark.parametrize("raw", ["1E+3", "+12.30", " 12.30", "12.", ".5", "1,234.56"])
    def test_a_string_off_the_wire_pattern_is_rejected(self, raw):
        with pytest.raises(ValidationError):
            _usd_txn(raw)


def _located_txn(location) -> ScrapedTransaction:
    """A synthetic movement carrying `location` (a dict, a model or None)."""
    return ScrapedTransaction(
        institution="banchile",
        product_kind="credit_card",
        description="COMPRA SINTETICA",
        amount=-999_999,
        transaction_date=date(2026, 8, 21),
        external_id="bch_ref_00000000000",
        location=location,
    )


class TestTransactionLocation:
    """`location` is optional, every field independent (V025)."""

    def test_location_defaults_to_none(self):
        assert _located_txn(None).location is None

    def test_fields_are_trimmed_and_blank_means_absent(self):
        location = _located_txn(
            {"name": "  Tienda Ficticia ", "city": " CIUDAD FICTICIA", "country": "   "}
        ).location

        assert location == TransactionLocation(name="Tienda Ficticia", city="CIUDAD FICTICIA")
        assert location is not None
        assert location.country is None

    def test_text_is_not_recased(self):
        """Stored as the source spells it, like descriptions."""
        location = _located_txn({"city": "CIUDAD FICTICIA"}).location

        assert location is not None
        assert location.city == "CIUDAD FICTICIA"

    def test_an_all_blank_location_collapses_to_none(self):
        assert _located_txn({"city": "", "country": " "}).location is None

    def test_coordinates_round_to_the_stored_scale(self):
        location = _located_txn({"latitude": -33.0000004, "longitude": -70.0}).location

        assert location is not None
        assert location.latitude == -33.0
        assert location.longitude == -70.0

    @pytest.mark.parametrize(
        "coordinates",
        [
            {"latitude": -33.0},
            {"longitude": -70.0},
            {"latitude": 90.5, "longitude": 0},
            {"latitude": 0, "longitude": -180.5},
        ],
    )
    def test_bad_coordinates_are_rejected(self, coordinates):
        with pytest.raises(ValidationError):
            _located_txn(coordinates)

    def test_overlong_text_and_unknown_keys_are_rejected(self):
        with pytest.raises(ValidationError):
            _located_txn({"city": "X" * 201})
        with pytest.raises(ValidationError):
            _located_txn({"street": "Calle Ficticia 123"})


class TestCreditCardStatement:
    """The latest statement rides in the card's metrics; the cycle days in its
    attributes. Every figure and date is synthetic."""

    STATEMENT = {
        "statement_date": "2026-01-15",
        "next_statement_date": "2026-02-15",
        "payment_due_date": "2026-01-30",
        "billed_amount": 2_500_000,
        "minimum_payment": 1_000_000,
    }

    def test_the_statement_fields_round_trip(self):
        payload = {
            "kind": "credit_card",
            **VALID_METRICS["credit_card"],
            **self.STATEMENT,
        }

        metrics = METRICS_ADAPTER.validate_python(payload)

        assert isinstance(metrics, CreditCardMetrics)
        assert metrics.statement_date == date(2026, 1, 15)
        assert metrics.next_statement_date == date(2026, 2, 15)
        assert metrics.payment_due_date == date(2026, 1, 30)
        assert metrics.billed_amount == 2_500_000
        assert metrics.minimum_payment == 1_000_000
        assert metrics.model_dump(mode="json", exclude_none=True) == payload
        # The statement does not change what the card headlines.
        assert metrics.headline() == EXPECTED_HEADLINE["credit_card"]

    def test_a_card_read_without_its_statement_reports_none(self):
        metrics = CreditCardMetrics(available=1_000_000)

        for field in self.STATEMENT:
            assert getattr(metrics, field) is None

    def test_a_usd_statement_keeps_its_cents_and_may_lack_a_minimum(self):
        metrics = CreditCardMetrics(available=1234.56, billed_amount=1234.56)

        assert metrics.billed_amount == 1234.56
        assert metrics.minimum_payment is None

    def test_the_statement_amounts_carry_a_currency_denomination(self):
        props = CreditCardMetrics.model_json_schema()["properties"]

        assert props["billed_amount"]["denomination"] == "currency"
        assert props["minimum_payment"]["denomination"] == "currency"

    @pytest.mark.parametrize("field", ["statement_day", "due_day"])
    @pytest.mark.parametrize("day", [1, 31])
    def test_a_cycle_day_in_range_is_accepted(self, field, day):
        assert getattr(CreditCardAttributes(**{field: day}), field) == day

    @pytest.mark.parametrize("field", ["statement_day", "due_day"])
    @pytest.mark.parametrize("day", [0, 32, -1])
    def test_a_cycle_day_out_of_range_is_rejected(self, field, day):
        with pytest.raises(ValidationError):
            CreditCardAttributes(**{field: day})


def _card_txn(**fields) -> ScrapedTransaction:
    """A synthetic card charge; `fields` override the defaults."""
    values = {
        "institution": "banchile",
        "product_kind": "credit_card",
        "description": "COMPRA SINTETICA",
        "amount": -999_999,
        "transaction_date": date(2026, 1, 10),
        "external_id": "bch_ref_00000000000",
    }
    values.update(fields)
    return ScrapedTransaction.model_validate(values)


class TestTransactionMerchantCategoryAndPending:
    """V055: an optional four-digit MCC and an optional pending flag."""

    @pytest.mark.parametrize("code", ["5812", "0742"])
    def test_a_four_digit_code_is_accepted(self, code):
        assert _card_txn(merchant_category_code=code).merchant_category_code == code

    @pytest.mark.parametrize("code", ["581", "58120", "58a2", "", " 5812"])
    def test_anything_else_is_rejected(self, code):
        with pytest.raises(ValidationError):
            _card_txn(merchant_category_code=code)

    def test_both_default_to_not_reported(self):
        txn = _card_txn()

        assert (txn.merchant_category_code, txn.is_pending) == (None, None)

    @pytest.mark.parametrize("status", ["unbilled", None])
    def test_an_unbilled_or_unreported_movement_may_be_pending(self, status):
        assert _card_txn(billing_status=status, is_pending=True).is_pending is True

    def test_a_billed_movement_cannot_be_pending(self):
        with pytest.raises(ValidationError, match="cannot be pending"):
            _card_txn(billing_status="billed", is_pending=True)


class TestTransactionBillingStatus:
    """`billing_status` and `statement_date` are optional, and a statement
    date only travels with a billed movement (V044)."""

    def test_a_billed_movement_carries_its_statement_date(self):
        txn = _card_txn(billing_status="billed", statement_date=date(2026, 1, 15))

        assert txn.billing_status == "billed"
        assert txn.statement_date == date(2026, 1, 15)

    def test_a_billed_movement_may_lack_a_statement_date(self):
        """A source that only says which view a charge sat in has no date."""
        txn = _card_txn(billing_status="billed")

        assert (txn.billing_status, txn.statement_date) == ("billed", None)

    def test_an_unbilled_movement_has_no_statement(self):
        txn = _card_txn(billing_status="unbilled")

        assert (txn.billing_status, txn.statement_date) == ("unbilled", None)

    @pytest.mark.parametrize("status", ["unbilled", None])
    def test_a_statement_date_without_a_billed_status_is_rejected(self, status):
        with pytest.raises(ValidationError, match="statement_date needs"):
            _card_txn(billing_status=status, statement_date=date(2026, 1, 15))

    @pytest.mark.parametrize("status", ["facturado", "BILLED", "pending", ""])
    def test_an_unknown_status_is_rejected(self, status):
        with pytest.raises(ValidationError):
            _card_txn(billing_status=status)

    def test_both_round_trip_through_json(self):
        txn = _card_txn(billing_status="billed", statement_date=date(2026, 1, 15))

        dumped = txn.model_dump(mode="json")

        assert (dumped["billing_status"], dumped["statement_date"]) == (
            "billed",
            "2026-01-15",
        )
        assert ScrapedTransaction.model_validate(dumped) == txn

    def test_the_json_schema_describes_both_fields(self):
        props = ScrapedTransaction.model_json_schema()["properties"]

        assert {"enum": ["unbilled", "billed"], "type": "string"} in props["billing_status"][
            "anyOf"
        ]
        assert {"format": "date", "type": "string"} in props["statement_date"]["anyOf"]
        assert props["billing_status"]["default"] is None


def _usd_rate(**fields) -> ScrapedExchangeRate:
    """A synthetic product-scoped USD rate; `fields` override the defaults."""
    values = {
        "institution": "banchile",
        "base_currency": "USD",
        "rate": "950.00",
        "product": {"kind": "credit_card", "currency": "USD"},
        "source": "Pago internacional de tarjeta",
        "reported_as_of": "2026-01-01",
    }
    values.update(fields)
    return ScrapedExchangeRate.model_validate(values)


class TestScrapedExchangeRate:
    """The exchange-rate envelope fits `exchange_rates` (V024)."""

    def test_defaults_quote_clp_and_carries_the_product_identity(self):
        rate = _usd_rate()

        assert rate.quote_currency == "CLP"
        assert rate.rate == Decimal("950.00")
        assert rate.reported_as_of == date(2026, 1, 1)
        assert rate.product == ProductRef(kind="credit_card", currency="USD", external_ref=None)

    def test_an_institution_wide_rate_has_no_product(self):
        rate = _usd_rate(product=None, reported_as_of=None)

        assert rate.product is None
        assert rate.reported_as_of is None

    @pytest.mark.parametrize("raw", [999.99, "999.99", Decimal("999.99")])
    def test_number_string_and_decimal_rates_agree(self, raw):
        assert _usd_rate(rate=raw).rate == Decimal("999.99")

    @pytest.mark.parametrize(
        "raw",
        [0, -1, "0", "1.123456789", 10**12, "NaN", float("inf"), "1,5", "1E+3", True],
        ids=[
            "zero",
            "negative",
            "zero-string",
            "nine-decimals",
            "too-large",
            "nan",
            "inf",
            "comma",
            "exponent",
            "bool",
        ],
    )
    def test_rates_the_column_cannot_hold_are_rejected(self, raw):
        with pytest.raises(ValidationError):
            _usd_rate(rate=raw)

    def test_a_product_rate_prices_its_own_currency(self):
        with pytest.raises(ValidationError, match="does not match base_currency"):
            _usd_rate(product={"kind": "credit_card", "currency": "EUR"})

    def test_base_and_quote_must_differ(self):
        with pytest.raises(ValidationError, match="are both 'CLP'"):
            _usd_rate(base_currency="CLP", product=None)

    @pytest.mark.parametrize("code", ["usd", "US", "U$D", ""])
    def test_currency_codes_are_upper_case(self, code):
        with pytest.raises(ValidationError):
            _usd_rate(base_currency=code, product=None)

    @pytest.mark.parametrize("source", ["", "   "])
    def test_the_source_label_is_required(self, source):
        with pytest.raises(ValidationError):
            _usd_rate(source=source)

    def test_unknown_fields_are_rejected(self):
        with pytest.raises(ValidationError):
            _usd_rate(nombre="TITULAR SINTETICO")
        with pytest.raises(ValidationError):
            _usd_rate(product={"kind": "credit_card", "currency": "USD", "id": "0"})

    def test_the_json_schema_describes_both_wire_forms(self):
        prop = ScrapedExchangeRate.model_json_schema()["properties"]["rate"]

        assert {"type": "number", "exclusiveMinimum": 0} in prop["anyOf"]
        (string_form,) = [m for m in prop["anyOf"] if m.get("type") == "string"]
        assert string_form["pattern"] == r"^\d{1,12}(\.\d{1,8})?$"


def _price_history(**fields) -> ScrapedPriceHistory:
    """A synthetic two-day ACME series; `fields` override the defaults."""
    values = {
        "institution": "fintual",
        "product": {"kind": "stock", "currency": "USD", "external_ref": "stock:0001"},
        "points": [
            {"date": "2026-01-02", "price": 100.0},
            {"date": "2026-01-05", "price": "250.5"},
        ],
    }
    values.update(fields)
    return ScrapedPriceHistory.model_validate(values)


class TestScrapedPriceHistory:
    """The price-history envelope fits `product_prices` (V038)."""

    def test_carries_the_product_identity_and_its_points(self):
        history = _price_history()

        assert history.product == ProductRef(
            kind="stock", currency="USD", external_ref="stock:0001"
        )
        assert history.points == [
            DailyPrice(date=date(2026, 1, 2), price=Decimal("100.0")),
            DailyPrice(date=date(2026, 1, 5), price=Decimal("250.5")),
        ]

    @pytest.mark.parametrize("raw", [250.5, "250.5", Decimal("250.5")])
    def test_number_string_and_decimal_prices_agree(self, raw):
        assert DailyPrice(date="2026-01-02", price=raw).price == Decimal("250.5")

    @pytest.mark.parametrize(
        "raw",
        [0, -1, "0", -0.5, "1.123456789", 10**12, "NaN", float("inf"), "1,5", "1E+3", " 1", True],
        ids=[
            "zero",
            "negative",
            "zero-string",
            "negative-fraction",
            "nine-decimals",
            "too-large",
            "nan",
            "inf",
            "comma",
            "exponent",
            "padded",
            "bool",
        ],
    )
    def test_prices_the_column_cannot_hold_are_rejected(self, raw):
        with pytest.raises(ValidationError):
            DailyPrice(date="2026-01-02", price=raw)

    def test_eight_decimals_fit(self):
        assert DailyPrice(date="2026-01-02", price="0.12345678").price == Decimal("0.12345678")

    def test_a_day_appears_at_most_once(self):
        with pytest.raises(ValidationError, match="repeat the day"):
            _price_history(
                points=[
                    {"date": "2026-01-02", "price": 100.0},
                    {"date": "2026-01-02", "price": 250.5},
                ]
            )

    def test_a_history_has_at_least_one_point(self):
        with pytest.raises(ValidationError):
            _price_history(points=[])

    def test_a_history_is_bounded(self):
        start = date(2000, 1, 1).toordinal()
        points = [{"date": date.fromordinal(start + n), "price": 100.0} for n in range(4001)]

        with pytest.raises(ValidationError):
            _price_history(points=points)

    def test_unknown_fields_are_rejected(self):
        with pytest.raises(ValidationError):
            _price_history(nombre="TITULAR SINTETICO")
        with pytest.raises(ValidationError):
            _price_history(points=[{"date": "2026-01-02", "price": 100.0, "volume": 1}])
        with pytest.raises(ValidationError):
            _price_history(product={"kind": "stock", "currency": "USD", "id": "0001"})

    def test_a_point_is_immutable(self):
        point = DailyPrice(date="2026-01-02", price=100.0)

        with pytest.raises(ValidationError):
            point.price = Decimal("250.5")  # ty: ignore[invalid-assignment]  # deliberate invalid input

    def test_the_generated_json_schema_exports_it(self):
        schema_path = (
            Path(__file__).resolve().parent.parent / "generated" / "product-model.schema.json"
        )
        defs = json.loads(schema_path.read_text(encoding="utf-8"))["$defs"]

        assert defs["ScrapedPriceHistory"]["properties"]["points"]["items"] == {
            "$ref": "#/$defs/DailyPrice"
        }
        price = defs["DailyPrice"]["properties"]["price"]
        assert {"type": "number", "exclusiveMinimum": 0} in price["anyOf"]
        (string_form,) = [m for m in price["anyOf"] if m.get("type") == "string"]
        assert string_form["pattern"] == r"^\d{1,12}(\.\d{1,8})?$"


def _foreign_txn(**fields) -> ScrapedTransaction:
    """A synthetic USD card purchase made in another currency."""
    return ScrapedTransaction(
        institution="banchile",
        product_kind="credit_card",
        description="COMPRA SINTETICA EXTRANJERA",
        amount="-50.50",
        transaction_date=date(2026, 8, 21),
        external_id="bch_ref_00000000000",
        currency="USD",
        **fields,
    )


class TestTransactionOriginalCurrency:
    """V054: the merchant's amount and ISO alpha currency travel as a pair."""

    def test_a_pair_is_stored_to_cents(self):
        txn = _foreign_txn(original_amount="-1000", original_currency="MXN")

        assert (str(txn.original_amount), txn.original_currency) == ("-1000.00", "MXN")

    @pytest.mark.parametrize(
        "fields",
        [
            pytest.param({"original_amount": "-1000.00"}, id="amount-alone"),
            pytest.param({"original_currency": "MXN"}, id="currency-alone"),
            pytest.param(
                {"original_amount": "-1000.00", "original_currency": "484"}, id="numeric-code"
            ),
            pytest.param(
                {"original_amount": "-1000.00", "original_currency": "mxn"}, id="lowercase"
            ),
            pytest.param(
                {"original_amount": "-1e3", "original_currency": "MXN"}, id="exponent-string"
            ),
        ],
    )
    def test_a_broken_pair_is_rejected(self, fields):
        with pytest.raises(ValidationError):
            _foreign_txn(**fields)
