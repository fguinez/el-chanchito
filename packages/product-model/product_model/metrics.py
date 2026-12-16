"""Per-scrape observation payloads, one class per product kind.

Metrics are snapshotted to history on change and denormalized as the latest
value on the product. Each class promotes one field via `headline()`; the
writer stores it in the universal `current_balance` column.

Conventions: CLP amounts are int, USD/crypto amounts are float, dates are
`datetime.date` (a quote time is a `datetime.datetime`), percentages are
percent numbers (e.g. 4.2 for 4.2%). Every
numeric field carries a `json_schema_extra={"denomination": ...}` marker
("currency" for amounts in the product's currency, "percent" for percent
numbers, "count" for unit counts); the codegen raises if one is missing.
"""

import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class BaseMetrics(BaseModel):
    """Common base for every per-kind metrics payload."""

    model_config = ConfigDict(extra="forbid")

    def headline(self) -> float | None:
        """Value promoted to the universal current_balance column."""
        raise NotImplementedError


def _annual_rate_pct_field():
    """`annual_rate_pct`: the yield rate an institution quotes for a balance."""
    return Field(
        None,
        description=("Annual yield rate as a percent number, as reported by the institution."),
        json_schema_extra={"denomination": "percent"},
    )


def _yield_profit_field():
    """`profit`: the gain an institution reports a yielding balance has earned."""
    return Field(
        None,
        description="Accumulated gain as reported by the institution.",
        json_schema_extra={"denomination": "currency"},
    )


def _yield_profit_12m_field():
    """`profit_12m`: the gain a yielding balance earned over the last 12 months."""
    return Field(
        None,
        description=("Gain over the last 12 months, as reported by the institution."),
        json_schema_extra={"denomination": "currency"},
    )


class BankAccountMetrics(BaseMetrics):
    """Shared observation fields for bank accounts (checking/savings/vista)."""

    balance: float = Field(
        description="Available balance in account currency (Saldo disponible).",
        json_schema_extra={"denomination": "currency"},
    )
    accounting_balance: float | None = Field(
        None,
        description="Accounting balance in account currency (Saldo contable).",
        json_schema_extra={"denomination": "currency"},
    )
    reported_as_of: datetime.date | None = Field(
        None, description="Date the institution printed next to the balance."
    )

    def headline(self) -> float | None:
        return self.balance


class RevolvingCreditMetrics(BaseMetrics):
    """Shared observation fields for revolving credit (credit_card/line_of_credit)."""

    available: float = Field(
        description="Available credit in product currency (Disponible).",
        json_schema_extra={"denomination": "currency"},
    )
    limit: float | None = Field(
        None,
        description="Total credit limit in product currency (Cupo total).",
        json_schema_extra={"denomination": "currency"},
    )
    owed: float | None = Field(
        None,
        description="Amount drawn as reported by the bank (Utilizado / Monto utilizado).",
        json_schema_extra={"denomination": "currency"},
    )

    def headline(self) -> float | None:
        return self.available


class InstallmentLoanMetrics(BaseMetrics):
    """Shared observation fields for installment loans (loan/mortgage)."""

    owed: int = Field(
        description="Outstanding amount owed in CLP.",
        json_schema_extra={"denomination": "currency"},
    )
    installments_paid: int | None = Field(
        None,
        description="Number of installments already paid.",
        json_schema_extra={"denomination": "count"},
    )
    next_payment_date: datetime.date | None = Field(
        None, description="Due date of the next installment."
    )
    next_payment_amount: int | None = Field(
        None,
        description="Amount of the next installment in CLP.",
        json_schema_extra={"denomination": "currency"},
    )

    def headline(self) -> float | None:
        return self.owed


class CheckingMetrics(BankAccountMetrics):
    """Observation for a checking account; headline is `balance`."""

    kind: Literal["checking"] = Field(
        "checking", description='Payload discriminator; always "checking".'
    )


class SavingsMetrics(BankAccountMetrics):
    """Observation for a savings account; headline is `balance`."""

    kind: Literal["savings"] = Field(
        "savings", description='Payload discriminator; always "savings".'
    )
    annual_rate_pct: float | None = _annual_rate_pct_field()
    profit: float | None = _yield_profit_field()


class VistaMetrics(BankAccountMetrics):
    """Observation for a vista account; headline is `balance`."""

    kind: Literal["vista"] = Field("vista", description='Payload discriminator; always "vista".')


class WalletMetrics(BaseMetrics):
    """Observation for an app wallet; headline is `balance`."""

    kind: Literal["wallet"] = Field("wallet", description='Payload discriminator; always "wallet".')
    balance: float = Field(
        description="Wallet balance in the wallet currency (whole pesos for CLP).",
        json_schema_extra={"denomination": "currency"},
    )
    annual_rate_pct: float | None = _annual_rate_pct_field()
    profit_12m: float | None = _yield_profit_12m_field()

    def headline(self) -> float | None:
        return self.balance


class TermDepositMetrics(BaseMetrics):
    """Observation for a term deposit; headline is `balance`."""

    kind: Literal["term_deposit"] = Field(
        "term_deposit", description='Payload discriminator; always "term_deposit".'
    )
    balance: int = Field(
        description="Current value of the deposit in CLP.",
        json_schema_extra={"denomination": "currency"},
    )

    def headline(self) -> float | None:
        return self.balance


class CreditCardMetrics(RevolvingCreditMetrics):
    """Observation for a credit card; headline is `available`."""

    kind: Literal["credit_card"] = Field(
        "credit_card", description='Payload discriminator; always "credit_card".'
    )
    reported_as_of: datetime.date | None = Field(
        None, description="Date the institution printed next to the card figures."
    )
    # The latest statement (estado de cuenta) the institution showed; a scrape
    # that could not read it leaves every one of these None.
    statement_date: datetime.date | None = Field(
        None,
        description="Closing date of the latest statement (Fecha de facturación).",
    )
    next_statement_date: datetime.date | None = Field(
        None,
        description=("Next closing date, as the institution prints it (Próxima facturación)."),
    )
    payment_due_date: datetime.date | None = Field(
        None,
        description=("Payment due date of the latest statement (Pagar hasta / Vencimiento)."),
    )
    billed_amount: float | None = Field(
        None,
        description=(
            "Amount billed on the latest statement, in product currency (Monto facturado)."
        ),
        json_schema_extra={"denomination": "currency"},
    )
    minimum_payment: float | None = Field(
        None,
        description=("Minimum payment of the latest statement, in product currency (Pago mínimo)."),
        json_schema_extra={"denomination": "currency"},
    )
    previous_balance: float | None = Field(
        None,
        description=(
            "Amount the previous statement billed, as the latest statement "
            "carries it over, in product currency (Saldo anterior facturado)."
        ),
        json_schema_extra={"denomination": "currency"},
    )
    payments: float | None = Field(
        None,
        description=(
            "Payments credited during the latest statement's period, as a "
            "positive amount in product currency (Total pagos)."
        ),
        json_schema_extra={"denomination": "currency"},
    )
    transferred_to_local_currency: float | None = Field(
        None,
        description=(
            "Foreign-currency debt the latest statement moved to the "
            "local-currency statement, to be paid in local currency, in "
            "product currency (Traspaso a moneda nacional)."
        ),
        json_schema_extra={"denomination": "currency"},
    )


class DebitCardMetrics(BaseMetrics):
    """Observation for a debit card; empty — money lives in the parent checking."""

    kind: Literal["debit_card"] = Field(
        "debit_card", description='Payload discriminator; always "debit_card".'
    )

    def headline(self) -> float | None:
        return None


class PrepaidCardMetrics(BaseMetrics):
    """Observation for a prepaid card; headline is `balance`."""

    kind: Literal["prepaid_card"] = Field(
        "prepaid_card", description='Payload discriminator; always "prepaid_card".'
    )
    balance: int = Field(
        description="Prepaid balance in CLP.",
        json_schema_extra={"denomination": "currency"},
    )

    def headline(self) -> float | None:
        return self.balance


class LineOfCreditMetrics(RevolvingCreditMetrics):
    """Observation for a line of credit; headline is `available`."""

    kind: Literal["line_of_credit"] = Field(
        "line_of_credit", description='Payload discriminator; always "line_of_credit".'
    )


class LoanMetrics(InstallmentLoanMetrics):
    """Observation for a consumer loan; headline is `owed`."""

    kind: Literal["loan"] = Field("loan", description='Payload discriminator; always "loan".')


class MortgageMetrics(InstallmentLoanMetrics):
    """Observation for a mortgage; headline is `owed`."""

    kind: Literal["mortgage"] = Field(
        "mortgage", description='Payload discriminator; always "mortgage".'
    )


class InvestmentMetrics(BaseMetrics):
    """Observation for an investment position; headline is `nav`."""

    kind: Literal["investment"] = Field(
        "investment", description='Payload discriminator; always "investment".'
    )
    nav: float = Field(
        description="Current market value of the position (net asset value).",
        json_schema_extra={"denomination": "currency"},
    )
    deposited: float | None = Field(
        None,
        description="Total amount deposited to date.",
        json_schema_extra={"denomination": "currency"},
    )
    profit: float | None = Field(
        None,
        description="Cumulative profit as reported (nav minus deposited).",
        json_schema_extra={"denomination": "currency"},
    )
    var_daily_pct: float | None = Field(
        None,
        description="Daily variation as a percent number (Var. diaria).",
        json_schema_extra={"denomination": "percent"},
    )
    var_30d_pct: float | None = Field(
        None,
        description="30-day variation as a percent number (Var. 30 días).",
        json_schema_extra={"denomination": "percent"},
    )
    var_ytd_pct: float | None = Field(
        None,
        description="Year-to-date variation as a percent number (Var. año).",
        json_schema_extra={"denomination": "percent"},
    )

    def headline(self) -> float | None:
        return self.nav


class StockMetrics(BaseMetrics):
    """Observation for a stock position; headline is `nav`."""

    kind: Literal["stock"] = Field("stock", description='Payload discriminator; always "stock".')
    nav: float = Field(
        description="Current market value of the position (net asset value).",
        json_schema_extra={"denomination": "currency"},
    )
    deposited: float | None = Field(
        None,
        description=(
            "Net amount invested to date: deposits minus withdrawals and sales "
            "(negative once more came out than went in)."
        ),
        json_schema_extra={"denomination": "currency"},
    )
    profit: float | None = Field(
        None,
        description="Cumulative profit as reported (nav minus deposited).",
        json_schema_extra={"denomination": "currency"},
    )
    units: float | None = Field(
        None,
        description="Units held, e.g. shares of a stock position (fractional).",
        json_schema_extra={"denomination": "count"},
    )
    unit_price: float | None = Field(
        None,
        description="Latest market price per unit, in the product currency.",
        json_schema_extra={"denomination": "currency"},
    )
    average_cost: float | None = Field(
        None,
        description="Average cost per unit of the units held.",
        json_schema_extra={"denomination": "currency"},
    )
    unrealized_profit: float | None = Field(
        None,
        description="Gain or loss on the units still held (nav minus their cost).",
        json_schema_extra={"denomination": "currency"},
    )
    unrealized_profit_pct: float | None = Field(
        None,
        description="Unrealized profit as a percent number of the cost of the units held.",
        json_schema_extra={"denomination": "percent"},
    )
    realized_profit: float | None = Field(
        None,
        description="Gain or loss already realized by selling units.",
        json_schema_extra={"denomination": "currency"},
    )
    dividends: float | None = Field(
        None,
        description="Total dividends received (net).",
        json_schema_extra={"denomination": "currency"},
    )
    unit_price_as_of: datetime.datetime | None = Field(
        None, description="When `unit_price` was quoted."
    )

    def headline(self) -> float | None:
        return self.nav


class CryptoMetrics(BaseMetrics):
    """Observation for a crypto holding; headline is `units`."""

    kind: Literal["crypto"] = Field("crypto", description='Payload discriminator; always "crypto".')
    units: float = Field(
        description="Coin units held (fractional).",
        json_schema_extra={"denomination": "currency"},
    )
    frozen: float | None = Field(
        None,
        description="Units locked in open orders.",
        json_schema_extra={"denomination": "currency"},
    )
    pending: float | None = Field(
        None,
        description="Units pending confirmation.",
        json_schema_extra={"denomination": "currency"},
    )

    def headline(self) -> float | None:
        return self.units


class OtherMetrics(BaseMetrics):
    """Observation for an uncategorized product; headline is `balance` if known."""

    kind: Literal["other"] = Field("other", description='Payload discriminator; always "other".')
    balance: int | None = Field(
        None,
        description="Balance in CLP when known.",
        json_schema_extra={"denomination": "currency"},
    )

    def headline(self) -> float | None:
        return self.balance
