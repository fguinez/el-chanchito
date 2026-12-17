"""Tests for the Banco Falabella scraper: parsers, ids, and the two legs.

The page text and table rows are written from scratch to mirror the shape of the
dashboard product cards, the card-detail movements table, and the checking and
línea detail views; every identifier, figure, rate, merchant and person is
synthetic. No test launches a browser: the
scraper legs run against a faked `fetch_session`.
"""

import asyncio
import dataclasses
import json
import os
from datetime import date
from decimal import Decimal
from types import SimpleNamespace
from typing import Any

import pytest

os.environ.setdefault("BANCO_FALABELLA_RUT", "00.000.000-0")
os.environ.setdefault("BANCO_FALABELLA_PASSWORD", "synthetic-password")

from product_model import (
    CheckingAttributes,
    CheckingMetrics,
    CreditCardAttributes,
    CreditCardMetrics,
    LineOfCreditAttributes,
    LineOfCreditMetrics,
)
from scrapers.backends import banco_falabella_web as web
from scrapers.backends.banco_falabella_web import (
    BancoFalabellaLoginError,
    FalabellaSession,
    RawBalance,
    RawCheckingBalance,
    RawCheckingMovement,
    RawLineBalance,
    RawStatement,
)
from scrapers.errors import LoginError, ScraperError
from scrapers.institutions import banco_falabella as mod
from scrapers.institutions.banco_falabella import (
    BancoFalabellaScraper,
    checking_external_id_for,
    external_id_for,
)
from tests.narrowing import attributes_as, metrics_as, present

# The dashboard product card innerText (synthetic). Each cupo amount is the line
# BEFORE its label; the Avance "Monto disponible" line is a cash-advance figure
# the parser must not read as a card balance.
_DASHBOARD_CARD_TEXT = """CMR Mastercard
• • • • 1234
$ 2.500.000
Cupo de compras
$ 999.999
Cupo utilizado
Avance
$ 1.500.001
Cupo disponible
$ 1.000.000
Monto disponible
Estado de cuenta
Pagar
Simular / Transferir"""


# The Cuenta Corriente and Línea de Crédito dashboard cards (synthetic), in the
# same amount-then-label layout as the credit card. Every figure is a
# placeholder from the canonical fake set: the línea's three are distinct so a
# swapped label shows, and deliberately do not add up (nothing cross-checks
# them).
_CHECKING_CARD_TEXT = """Cuenta Corriente
00-000-00000-01
$ 1.000.000
Saldo contable
$ 999.999
Saldo disponible
Transf. entre cuentas
Transferir a terceros"""

_LINE_CARD_TEXT = """Línea de Crédito
00-000-00000-02
$ 2.500.000
Cupo autorizado
$ 1.000.000
Saldo utilizado
$ 999.999
Saldo disponible
Aumentar mi línea
Pagar / Configurar"""

# The línea detail's "Detalle" block as innerText renders it: label and value
# with no space between them, then the movements table whose header repeats
# "Tasa diaria" as a column name.
_LINE_DETAIL_TEXT = """Detalle
Titular(es)NOMBRE SINTETICO
Fecha de activación01-01-2025
Tasa diaria1,23 %
Selecciona período
Detalle de movimientos
Fecha\tDescripción\tCargos\tAbonos\tMonto utilizado\tTasa diaria\tIntereses
No existen registros"""


def _cc_row(
    fecha="15-03-2025",
    descripcion="TRANSFERENCIA SINTETICA",
    cargo="",
    abono="$ 1.000.000",
    saldo="$ 2.500.000",
) -> list[str]:
    return [fecha, descripcion, cargo, abono, saldo]


def _checking(**overrides) -> RawCheckingBalance:
    checking = RawCheckingBalance(
        account_number="00-000-00000-01",
        available=Decimal(999_999),
        accounting=Decimal(1_000_000),
    )
    return dataclasses.replace(checking, **overrides)


def _line(**overrides) -> RawLineBalance:
    line = RawLineBalance(
        limit=Decimal(2_500_000),
        owed=Decimal(1_000_000),
        available=Decimal(999_999),
        daily_rate_pct=Decimal("1.23"),
    )
    return dataclasses.replace(line, **overrides)


def _row(
    fecha="15/03/2025",
    descripcion="COMPRA COMERCIO SINTETICO",
    persona="Titular",
    monto="$ 12.345",
    cuotas="01/01",
    cuota_a_pagar="$ 12.345",
) -> list[str]:
    return [fecha, descripcion, persona, monto, cuotas, cuota_a_pagar]


def _balance(**overrides) -> RawBalance:
    balance = RawBalance(
        name="CMR Mastercard",
        last4="1234",
        brand="Mastercard",
        limit=Decimal(2_500_000),
        owed=Decimal(999_999),
        available=Decimal(1_500_001),
    )
    return dataclasses.replace(balance, **overrides)


def _session(**overrides) -> FalabellaSession:
    movements = web.movements_from_rows(
        [
            _row(),
            _row(
                fecha="08/03/2025",
                descripcion="SERVICIO SINTETICO",
                persona="Adicional",
                monto="$ 6.789",
                cuotas="03/12",
                cuota_a_pagar="$ 2.500",
            ),
        ],
        "billed",
    )
    session = FalabellaSession(balance=_balance(), movements=movements, warnings=[])
    return dataclasses.replace(session, **overrides)


class TestParseClp:
    @pytest.mark.parametrize(
        ("raw", "expected"),
        [
            pytest.param("$1.000.000", Decimal(1_000_000), id="no-space"),
            pytest.param("$ 2.500.000", Decimal(2_500_000), id="spaced"),
            pytest.param("$ 999.999", Decimal(999_999), id="under-a-million"),
            pytest.param("$ 0", Decimal(0), id="zero"),
            pytest.param("$ 1.000,50", Decimal(1_001), id="half-up-rounds-up"),
            pytest.param("$ 1.000,49", Decimal(1_000), id="half-up-rounds-down"),
            pytest.param("-$ 1.000", Decimal(-1_000), id="negative"),
            pytest.param("$ -1.000", Decimal(-1_000), id="negative-after-spaced-marker"),
            pytest.param("$-1.000", Decimal(-1_000), id="negative-after-marker"),
        ],
    )
    def test_parses(self, raw, expected):
        """CLP figures parse to whole pesos, spaced or not, rounded half-up."""
        assert web.parse_clp(raw) == expected

    @pytest.mark.parametrize(
        "raw",
        [
            pytest.param("", id="blank"),
            pytest.param(None, id="none"),
            pytest.param("abc", id="letters"),
            pytest.param("$", id="marker-only"),
            pytest.param("   ", id="spaces"),
        ],
    )
    def test_rejects_junk(self, raw):
        """Anything without a digit to read is unparseable."""
        assert web.parse_clp(raw) is None


class TestParseDmy:
    @pytest.mark.parametrize(
        ("raw", "expected"),
        [
            pytest.param("15/03/2025", date(2025, 3, 15), id="day"),
            pytest.param("08/03/2025", date(2025, 3, 8), id="other-day"),
            pytest.param("15-03-2025", date(2025, 3, 15), id="dashed"),
        ],
    )
    def test_parses(self, raw, expected):
        """A DD/MM/YYYY date parses to the calendar date."""
        assert web.parse_dmy(raw) == expected

    @pytest.mark.parametrize("raw", ["", None, "2026-09-24", "32/01/2026", "15-03/2025"])
    def test_rejects_other_shapes(self, raw):
        """Other formats and impossible dates are None."""
        assert web.parse_dmy(raw) is None


class TestParseCuotas:
    @pytest.mark.parametrize(
        ("raw", "expected"),
        [
            pytest.param("01/01", (1, 1), id="single"),
            pytest.param("03/12", (3, 12), id="installment"),
        ],
    )
    def test_parses(self, raw, expected):
        """An installment counter parses to (current, total)."""
        assert web.parse_cuotas(raw) == expected

    @pytest.mark.parametrize("raw", ["", None, "1-2", "abc"])
    def test_rejects_junk(self, raw):
        """Anything but NN/NN is None."""
        assert web.parse_cuotas(raw) is None


class TestBalanceFromText:
    def test_reads_the_card(self):
        """The dashboard card yields the three cupos, the last4 and the brand."""
        balance = web.balance_from_text(_DASHBOARD_CARD_TEXT)

        assert balance.limit == Decimal(2_500_000)
        assert balance.owed == Decimal(999_999)
        assert balance.available == Decimal(1_500_001)
        assert balance.last4 == "1234"
        assert balance.brand == "Mastercard"
        assert balance.name == "CMR Mastercard"

    def test_avance_line_is_not_a_balance(self):
        """The Avance "Monto disponible" figure is never read as a card balance."""
        balance = web.balance_from_text(_DASHBOARD_CARD_TEXT)

        assert balance.available == Decimal(1_500_001)
        assert Decimal(1_000_000) not in (balance.limit, balance.owed, balance.available)

    def test_masked_number_with_asterisks(self):
        """The "**** 1234" masked form yields the same last4."""
        text = _DASHBOARD_CARD_TEXT.replace("• • • • 1234", "**** 1234")

        assert web.balance_from_text(text).last4 == "1234"

    def test_missing_figure_is_tolerated(self):
        """A card missing one label leaves that field None, keeping the others."""
        text = _DASHBOARD_CARD_TEXT.replace("$ 999.999\nCupo utilizado\n", "")

        balance = web.balance_from_text(text)

        assert balance.owed is None
        assert balance.limit == Decimal(2_500_000)
        assert balance.available == Decimal(1_500_001)


class TestMovementsFromRows:
    def test_happy_path(self):
        """Two rows become two movements with the parsed fields."""
        movements = web.movements_from_rows([_row(), _row(fecha="08/03/2025")], "billed")

        assert len(movements) == 2
        assert movements[0].transaction_date == date(2025, 3, 15)
        assert movements[0].persona == "Titular"
        assert movements[0].currency == "CLP"
        assert (movements[0].cuotas_current, movements[0].cuotas_total) == (1, 1)

    def test_charge_is_negative(self):
        """A plain purchase is money out."""
        movement = web.movements_from_rows([_row()], "billed")[0]

        assert movement.amount == Decimal(-12_345)

    @pytest.mark.parametrize(
        "descripcion",
        [
            pytest.param("PAGO PESOS SINTETICO", id="pago"),
            pytest.param("PAGOS RECIBIDOS SINTETICO", id="pagos"),
            pytest.param("ABONO SINTETICO", id="abono"),
            pytest.param("DEVOLUCION SINTETICA", id="devolucion"),
            pytest.param("REVERSA COMPRA SINTETICA", id="reversa"),
            pytest.param("ANULACION SINTETICA", id="anulacion"),
        ],
    )
    def test_payment_is_positive(self, descripcion):
        """A payment, abono, refund or reversal flips the amount positive."""
        movement = web.movements_from_rows([_row(descripcion=descripcion)], "billed")[0]

        assert movement.amount == Decimal(12_345)

    @pytest.mark.parametrize(
        "descripcion",
        [
            pytest.param("MERCADOPAGO*COMERCIO SINTETICO", id="pago-inside-merchant"),
            pytest.param("GRANULADOS SINTETICOS SPA", id="anula-inside-word"),
            pytest.param("ABONOSINTETICO SPA", id="abono-glued-to-a-name"),
        ],
    )
    def test_payment_word_inside_a_name_stays_a_charge(self, descripcion):
        """A payment word embedded in a merchant name never flips a charge."""
        movement = web.movements_from_rows([_row(descripcion=descripcion)], "billed")[0]

        assert movement.amount == Decimal(-12_345)

    @pytest.mark.parametrize(
        ("descripcion", "monto"),
        [
            pytest.param("NOTA CREDITO SINTETICA", "$-12.345", id="signed-credit"),
            pytest.param("PAGO PESOS SINTETICO", "-$ 12.345", id="signed-payment"),
            pytest.param("PAGO TARJETA SINTETICA", "-$12.345", id="portal-card-payment"),
        ],
    )
    def test_printed_sign_is_a_credit(self, descripcion, monto):
        """A "-" the portal prints marks a credit, whatever the description."""
        movement = web.movements_from_rows([_row(descripcion=descripcion, monto=monto)], "billed")[
            0
        ]

        assert movement.amount == Decimal(12_345)

    def test_amount_is_monto_total_not_cuota(self):
        """The amount is the full Monto total, not the monthly Cuota a pagar."""
        movement = web.movements_from_rows(
            [_row(monto="$ 6.789", cuota_a_pagar="$ 2.500")], "billed"
        )[0]

        assert movement.amount == Decimal(-6_789)

    @pytest.mark.parametrize(
        "row",
        [
            pytest.param(_row(fecha="no es fecha"), id="bad-date"),
            pytest.param(_row(monto="sin monto"), id="bad-amount"),
            pytest.param(["15/03/2025"], id="too-few-cells"),
        ],
    )
    def test_malformed_row_is_skipped_with_a_warning(self, row, caplog):
        """A row without a usable date or amount is dropped and logged."""
        with caplog.at_level("WARNING"):
            movements = web.movements_from_rows([row, _row()], "unbilled")

        assert len(movements) == 1
        assert "skip" in caplog.text.lower()


class TestBillingFromTheTab:
    """V044: the tab a card row was read from is its billing status."""

    def test_each_tab_tags_its_rows(self):
        (unbilled,) = web.movements_from_rows([_row()], "unbilled")
        (billed,) = web.movements_from_rows([_row()], "billed")

        assert (unbilled.billed, billed.billed) == (False, True)

    def test_an_unknown_section_tags_nothing(self):
        """Never guess: a row of unknown origin reports no status."""
        for section in ("", "checking", "Movimientos facturados"):
            (movement,) = web.movements_from_rows([_row()], section)
            assert movement.billed is None

    def test_only_billed_rows_take_the_statement_date(self):
        closing = date(2025, 3, 20)
        (unbilled,) = web.movements_from_rows([_row()], "unbilled", closing)
        (billed,) = web.movements_from_rows([_row()], "billed", closing)

        assert unbilled.statement_date is None
        assert billed.statement_date == closing

    @pytest.mark.parametrize(
        ("cuotas", "dated"),
        [
            pytest.param("01/01", True, id="single-payment"),
            pytest.param("01/12", True, id="first-installment"),
            pytest.param("", True, id="no-counter"),
            pytest.param("03/12", False, id="later-installment"),
            pytest.param("12/12", False, id="last-installment"),
        ],
    )
    def test_a_later_installment_is_billed_without_a_date(self, cuotas, dated):
        """Its first statement billed it earlier; this one's date would stick."""
        closing = date(2025, 3, 20)
        (movement,) = web.movements_from_rows([_row(cuotas=cuotas)], "billed", closing)

        assert movement.billed is True
        assert movement.statement_date == (closing if dated else None)


# The billed tab's selects as `_STATEMENT_SELECTS_JS` returns them (synthetic).
_STATEMENT_SELECT = {"value": "2025-03-20T03:00:00.000Z", "text": "20/03/2025", "options": 12}
_PERSONA_SELECT = {"value": "todos", "text": "Todos", "options": 3}


class TestStatementDateFromSelects:
    def test_the_date_select_gives_the_closing_date(self):
        selects = [_PERSONA_SELECT, _STATEMENT_SELECT]
        assert web.statement_date_from_selects(selects) == date(2025, 3, 20)

    def test_the_value_is_not_read(self):
        """The ISO value may sit a day off in UTC; the shown text is the date."""
        select = dict(_STATEMENT_SELECT, value="2025-03-19T23:00:00.000Z")
        assert web.statement_date_from_selects([select]) == date(2025, 3, 20)

    def test_no_date_select_is_none(self):
        assert web.statement_date_from_selects([_PERSONA_SELECT]) is None
        assert web.statement_date_from_selects([]) is None

    def test_a_month_name_is_not_a_date(self):
        select = dict(_STATEMENT_SELECT, text="Marzo 2025")
        assert web.statement_date_from_selects([select]) is None

    def test_two_disagreeing_dates_are_none(self):
        """Which one is the statement's is unknown, so neither is used."""
        other = dict(_STATEMENT_SELECT, text="20/02/2025")
        assert web.statement_date_from_selects([_STATEMENT_SELECT, other]) is None

    def test_the_same_date_twice_is_fine(self):
        selects = [_STATEMENT_SELECT, dict(_STATEMENT_SELECT)]
        assert web.statement_date_from_selects(selects) == date(2025, 3, 20)

    def test_malformed_input_is_none(self):
        assert web.statement_date_from_selects(None) is None
        assert web.statement_date_from_selects(["20/03/2025"]) is None
        assert web.statement_date_from_selects([{"text": None}]) is None


# The movements component's visible texts on each tab, as `_CARD_TEXTS_JS`
# returns them: the billed tab prints each value after its label, the unbilled
# one in the same text. Every date and figure is synthetic.
_BILLED_TEXTS = [
    "Pagar",
    "Ultimos movimientos",
    "Movimientos facturados",
    "Estados de Cuenta CMR",
    "Próximos Vencimientos",
    "Fecha de facturación",
    "20/03/2025",
    "Monto facturado",
    "$ 1.000.000",
    "Fecha de vencimiento",
    "05/04/2025",
    "Pago minimo",
    "$ 999.999",
    "Elige el mes de facturación",
]
_UNBILLED_TEXTS = [
    "Pagar",
    "Ultimos movimientos",
    "Próxima facturación 20/04/2025",
    "Próximo vencimiento 05/05/2025",
]


class TestStatementFromTexts:
    def test_the_billed_tab(self):
        assert web.statement_from_texts(_BILLED_TEXTS) == RawStatement(
            statement_date=date(2025, 3, 20),
            billed_amount=Decimal(1_000_000),
            payment_due_date=date(2025, 4, 5),
            minimum_payment=Decimal(999_999),
        )

    def test_the_unbilled_tab(self):
        """Label and date share one text; "Próximo vencimiento" is not read."""
        assert web.statement_from_texts(_UNBILLED_TEXTS) == RawStatement(
            next_statement_date=date(2025, 4, 20)
        )

    def test_labels_match_with_or_without_accents(self):
        texts = ["FECHA DE FACTURACION", "20/03/2025", "Pago mínimo", "$999.999"]
        statement = web.statement_from_texts(texts)
        assert statement.statement_date == date(2025, 3, 20)
        assert statement.minimum_payment == Decimal(999_999)

    def test_a_missing_value_is_none_not_the_next_label(self):
        texts = ["Monto facturado", "Fecha de vencimiento", "05/04/2025", "Pago minimo"]
        statement = web.statement_from_texts(texts)
        assert statement.billed_amount is None
        assert statement.payment_due_date == date(2025, 4, 5)
        assert statement.minimum_payment is None

    def test_a_garbled_value_is_none(self):
        texts = ["Fecha de facturación", "pronto", "Monto facturado", "1.000.000"]
        statement = web.statement_from_texts(texts)
        assert statement.statement_date is None
        assert statement.billed_amount is None  # an amount needs its "$"

    def test_the_select_label_is_not_the_statement_date(self):
        texts = ["Elige el mes de facturación", "20/03/2025"]
        assert web.statement_from_texts(texts) == RawStatement()

    def test_the_first_occurrence_wins(self):
        texts = ["Monto facturado", "$ 999.999", "Monto facturado", "$ 1.000.000"]
        assert web.statement_from_texts(texts).billed_amount == Decimal(999_999)

    def test_a_zero_amount_is_kept(self):
        texts = ["Monto facturado", "$0", "Pago minimo", "$ 0"]
        statement = web.statement_from_texts(texts)
        assert (statement.billed_amount, statement.minimum_payment) == (0, 0)

    def test_malformed_input_is_empty(self):
        assert web.statement_from_texts(None) == RawStatement()
        assert web.statement_from_texts([None, 3, "Monto facturado"]) == RawStatement()


class TestBilledStatement:
    _HEADER = RawStatement(
        statement_date=date(2025, 3, 20),
        billed_amount=Decimal(1_000_000),
        payment_due_date=date(2025, 4, 5),
        minimum_payment=Decimal(999_999),
    )

    def test_select_and_header_agree(self):
        assert web.billed_statement(date(2025, 3, 20), self._HEADER) == self._HEADER

    def test_either_date_alone_is_taken(self):
        no_date = RawStatement(billed_amount=Decimal(1_000_000))
        assert web.billed_statement(date(2025, 3, 20), no_date).statement_date == date(2025, 3, 20)
        assert web.billed_statement(None, self._HEADER).statement_date == date(2025, 3, 20)

    def test_disagreeing_dates_keep_nothing(self):
        """The tab was caught mid-render: no figure and no stamp is trusted."""
        assert web.billed_statement(date(2025, 2, 20), self._HEADER) == RawStatement()

    def test_a_due_date_before_the_closing_is_dropped(self):
        header = RawStatement(statement_date=date(2025, 3, 20), payment_due_date=date(2025, 3, 5))
        assert web.billed_statement(None, header).payment_due_date is None

    def test_the_next_closing_is_never_the_billed_tabs(self):
        header = RawStatement(next_statement_date=date(2025, 4, 20))
        assert web.billed_statement(None, header).next_statement_date is None


class _CardDetailPage:
    """The card detail: its statement select and texts, showing after `late` polls."""

    def __init__(self, selects, texts, late=0):
        self.selects = selects
        self.texts = texts
        self.late = late
        self.polls = 0

    def evaluate(self, script, *args):
        self.polls += 1
        ready = self.polls > self.late
        if script == web._STATEMENT_SELECTS_JS:
            return self.selects if ready else [_PERSONA_SELECT]
        assert script == web._CARD_TEXTS_JS
        return self.texts if ready else ["Pagar"]

    def wait_for_timeout(self, ms):
        pass


class TestReadBilled:
    def test_rows_are_billed_and_stamped(self, monkeypatch):
        monkeypatch.setattr(web, "_read_surface", lambda page, label, feed, previous: [_row()])
        page = _CardDetailPage([_STATEMENT_SELECT], _BILLED_TEXTS, late=2)

        movements, statement = web._read_billed(page, web._MovementsFeed(), [])

        closing = date(2025, 3, 20)
        assert statement == RawStatement(
            statement_date=closing,
            billed_amount=Decimal(1_000_000),
            payment_due_date=date(2025, 4, 5),
            minimum_payment=Decimal(999_999),
        )
        assert [(m.billed, m.statement_date) for m in movements] == [(True, closing)]

    def test_a_select_that_never_shows_leaves_the_date_to_the_header(self, monkeypatch):
        monkeypatch.setattr(web, "_read_surface", lambda page, label, feed, previous: [_row()])
        page = _CardDetailPage([_PERSONA_SELECT], _BILLED_TEXTS)

        movements, statement = web._read_billed(page, web._MovementsFeed(), [])

        assert statement.statement_date == date(2025, 3, 20)
        assert [m.statement_date for m in movements] == [date(2025, 3, 20)]

    def test_nothing_showing_leaves_every_figure_out(self, monkeypatch):
        """The rows are still billed; only their statement is unknown."""
        monkeypatch.setattr(web, "_read_surface", lambda page, label, feed, previous: [_row()])
        page = _CardDetailPage([_PERSONA_SELECT], ["Pagar"])

        movements, statement = web._read_billed(page, web._MovementsFeed(), [])

        assert statement == RawStatement()
        assert [(m.billed, m.statement_date) for m in movements] == [(True, None)]
        assert page.polls == 2 * web._STATEMENT_POLLS

    def test_a_surface_that_never_loaded_reads_no_statement(self, monkeypatch):
        monkeypatch.setattr(web, "_read_surface", lambda page, label, feed, previous: None)
        warnings = []
        page = _CardDetailPage([_STATEMENT_SELECT], _BILLED_TEXTS)

        assert web._read_billed(page, web._MovementsFeed(), warnings) == ([], RawStatement())
        assert warnings == ["Banco Falabella: billed movements surface never loaded"]


class _TabbedCardPage:
    """Both tabs: the unbilled one's texts until the billed one is read."""

    def __init__(self, unbilled_texts):
        self.unbilled_texts = unbilled_texts
        self.tab = "unbilled"

    def evaluate(self, script, *args):
        if script == web._STATEMENT_SELECTS_JS:
            return [_STATEMENT_SELECT, _PERSONA_SELECT]
        assert script == web._CARD_TEXTS_JS
        return self.unbilled_texts if self.tab == "unbilled" else _BILLED_TEXTS

    def wait_for_timeout(self, ms):
        pass


class TestCardMovementsStatement:
    def _read(self, monkeypatch, unbilled_texts):
        page = _TabbedCardPage(unbilled_texts)

        def read_surface(page, label, feed, previous=None, since=None):
            page.tab = "billed" if label == web._BILLED_TAB else "unbilled"
            return [_row()]

        monkeypatch.setattr(web, "_open_card_detail", lambda page: True)
        monkeypatch.setattr(web, "_read_surface", read_surface)
        return web._read_card_movements(page, web._MovementsFeed(), [])

    def test_the_unbilled_tab_gives_the_next_closing(self, monkeypatch):
        movements, statement = self._read(monkeypatch, _UNBILLED_TEXTS)

        assert [m.billed for m in movements] == [False, True]
        assert statement.statement_date == date(2025, 3, 20)
        assert statement.next_statement_date == date(2025, 4, 20)

    def test_a_next_closing_not_after_the_last_is_dropped(self, monkeypatch):
        stale = ["Próxima facturación 20/03/2025"]
        _, statement = self._read(monkeypatch, stale)

        assert statement.next_statement_date is None
        assert statement.statement_date == date(2025, 3, 20)

    def test_a_card_detail_that_never_opened_reads_nothing(self, monkeypatch):
        monkeypatch.setattr(web, "_open_card_detail", lambda page: False)
        warnings = []

        result = web._read_card_movements(_TabbedCardPage([]), web._MovementsFeed(), warnings)

        assert result == ([], RawStatement())
        assert warnings == ["Banco Falabella: could not open the card detail"]


class TestExternalId:
    def _movement(self, **overrides):
        return web.movements_from_rows([_row(**overrides)], "billed")[0]

    def test_prefix_and_length(self):
        """Every id is the bfal_ prefix plus a 16-char hash."""
        external_id = external_id_for(self._movement())

        assert external_id.startswith("bfal_")
        assert len(external_id) == len("bfal_") + 16

    def test_stable(self):
        """The same movement yields the same id on every call."""
        assert external_id_for(self._movement()) == external_id_for(self._movement())

    def test_distinct_movements_distinct_ids(self):
        """A different date or amount gives a different id."""
        a = external_id_for(self._movement())
        b = external_id_for(self._movement(fecha="08/03/2025"))
        c = external_id_for(self._movement(monto="$ 6.789", cuota_a_pagar="$ 6.789"))

        assert a != b
        assert a != c

    def test_description_rewrite_keeps_the_id(self):
        """Rewording the description never re-keys a movement."""
        before = self._movement()
        after = self._movement(descripcion="COMERCIO SINTETICO CON OTRO NOMBRE")

        assert external_id_for(before) == external_id_for(after)

    def test_cuotas_counter_change_keeps_the_id(self):
        """The installment counter changing between cycles never re-keys it."""
        before = self._movement(cuotas="01/12")
        after = self._movement(cuotas="03/12")

        assert external_id_for(before) == external_id_for(after)

    def test_same_id_across_the_two_legs(self):
        """A purchase seen as unbilled and later as billed keeps one id."""
        unbilled = web.movements_from_rows([_row()], "unbilled")[0]
        billed = web.movements_from_rows(
            [
                _row(
                    descripcion="COMERCIO SINTETICO (FACTURADO)",
                    cuotas="02/12",
                    cuota_a_pagar="$ 2.000",
                )
            ],
            "billed",
        )[0]

        assert external_id_for(unbilled) == external_id_for(billed)


class TestCheckingFromText:
    def test_reads_the_card(self):
        """Saldo disponible is the balance, Saldo contable the accounting one."""
        checking = web.checking_from_text(_CHECKING_CARD_TEXT)

        assert checking.available == Decimal(999_999)
        assert checking.accounting == Decimal(1_000_000)
        assert checking.account_number == "00-000-00000-01"

    def test_missing_figure_is_tolerated(self):
        """A card without its contable line still yields the available balance."""
        text = _CHECKING_CARD_TEXT.replace("$ 1.000.000\nSaldo contable\n", "")

        checking = web.checking_from_text(text)

        assert checking.available == Decimal(999_999)
        assert checking.accounting is None

    def test_amount_after_the_name_is_not_an_account_number(self):
        """Only a digit line that is not an amount is taken as the number."""
        checking = web.checking_from_text("Cuenta Corriente\n$ 999.999\nSaldo disponible")

        assert checking.account_number is None
        assert checking.available == Decimal(999_999)


class TestLineFromText:
    def test_reads_the_card(self):
        """Cupo autorizado, Saldo utilizado and Saldo disponible map to the line."""
        line = web.line_from_text(_LINE_CARD_TEXT)

        assert (line.limit, line.owed, line.available) == (
            Decimal(2_500_000),
            Decimal(1_000_000),
            Decimal(999_999),
        )
        assert line.daily_rate_pct is None


class TestDailyRate:
    def test_from_the_detail_text(self):
        """The label's figure is read, not the movements column header."""
        assert web.daily_rate_from_text(_LINE_DETAIL_TEXT) == Decimal("1.23")

    def test_column_header_alone_is_no_rate(self):
        """A page with only the column header yields None."""
        text = "Fecha\tDescripción\tCargos\tAbonos\tMonto utilizado\tTasa diaria\tIntereses"

        assert web.daily_rate_from_text(text) is None


class TestCheckingMovementsFromRows:
    def test_abono_is_money_in(self):
        """An Abono row is a positive amount with its running balance."""
        (movement,) = web.checking_movements_from_rows([_cc_row()])

        assert movement.transaction_date == date(2025, 3, 15)
        assert movement.description == "TRANSFERENCIA SINTETICA"
        assert movement.amount == Decimal(1_000_000)
        assert movement.balance == Decimal(2_500_000)
        assert movement.currency == "CLP"

    def test_cargo_is_money_out(self):
        """A Cargo row is a negative amount."""
        (movement,) = web.checking_movements_from_rows(
            [_cc_row(cargo="$ 999.999", abono="", saldo="$ 1.000.000")]
        )

        assert movement.amount == Decimal(-999_999)

    @pytest.mark.parametrize(
        ("cargo", "abono", "expected"),
        [
            pytest.param("$ 0", "$ 1.000.000", Decimal(1_000_000), id="zero-cargo"),
            pytest.param("$ 999.999", "$ 0", Decimal(-999_999), id="zero-abono"),
        ],
    )
    def test_zero_in_the_unused_column_is_absent(self, cargo, abono, expected):
        """A printed "$ 0" in the other column does not make the row ambiguous."""
        (movement,) = web.checking_movements_from_rows([_cc_row(cargo=cargo, abono=abono)])

        assert movement.amount == expected

    def test_blank_saldo_is_none(self):
        """A missing running balance does not drop the movement."""
        (movement,) = web.checking_movements_from_rows([_cc_row(saldo="")])

        assert movement.balance is None

    def test_filler_and_no_records_rows_are_dropped_silently(self, caplog):
        """The table's single-cell rows are not movements and not warnings."""
        rows = [[""], ["No existen registros"], _cc_row()]

        movements = web.checking_movements_from_rows(rows)

        assert len(movements) == 1
        assert "skipped" not in caplog.text

    @pytest.mark.parametrize(
        "row",
        [
            pytest.param(_cc_row(cargo="", abono=""), id="no-amount"),
            pytest.param(_cc_row(cargo="$ 0", abono="$ 0"), id="zero-both"),
            pytest.param(_cc_row(cargo="$ 999.999", abono="$ 1.000.000"), id="both-amounts"),
            pytest.param(_cc_row(fecha="sin fecha"), id="bad-date"),
        ],
    )
    def test_unusable_row_is_skipped_with_a_warning(self, row, caplog):
        """An unusable row is dropped and logged without its figures."""
        movements = web.checking_movements_from_rows([row, _cc_row()])

        assert len(movements) == 1
        assert "skipped 1 unusable checking rows" in caplog.text
        assert "999.999" not in caplog.text and "1.000.000" not in caplog.text


def _cc_movement(**overrides) -> RawCheckingMovement:
    movement = RawCheckingMovement(
        transaction_date=date(2025, 3, 15),
        description="TRANSFERENCIA SINTETICA",
        amount=Decimal(1_000_000),
        currency="CLP",
        balance=Decimal(2_500_000),
    )
    return dataclasses.replace(movement, **overrides)


class TestCheckingExternalId:
    def test_prefix_and_length(self):
        """bfal_cc_ plus 16 hex characters."""
        external_id = checking_external_id_for(_cc_movement())

        assert external_id.startswith("bfal_cc_")
        assert len(external_id) == len("bfal_cc_") + 16

    def test_stable_and_description_free(self):
        """The same movement keys the same, whatever its description says."""
        assert checking_external_id_for(_cc_movement()) == checking_external_id_for(
            _cc_movement(description="TRANSF. SINTETICA ABREVIADA")
        )

    def test_running_balance_tells_same_day_twins_apart(self):
        """Two equal same-day transfers differ by the balance after each."""
        first = _cc_movement(balance=Decimal(1_000_000))
        second = _cc_movement(balance=Decimal(2_500_000))

        assert checking_external_id_for(first) != checking_external_id_for(second)

    @pytest.mark.parametrize(
        "change",
        [
            pytest.param({"amount": Decimal(-1_000_000)}, id="direction"),
            pytest.param({"transaction_date": date(2025, 3, 16)}, id="date"),
            pytest.param({"balance": None}, id="blank-balance"),
        ],
    )
    def test_identity_fields_change_the_id(self, change):
        """Date, signed amount and balance are all part of the key."""
        assert checking_external_id_for(_cc_movement()) != checking_external_id_for(
            _cc_movement(**change)
        )


class TestPickGrid:
    def test_picks_by_product_name(self):
        """The grid whose name line matches is chosen, accents ignored."""
        texts = ["Cuenta Vista\n$ 999.999\nSaldo disponible", _CHECKING_CARD_TEXT]

        assert web._pick_grid(texts, web._CHECKING_NAME) == _CHECKING_CARD_TEXT
        assert web._pick_grid([_LINE_CARD_TEXT], web._LINE_NAME) == _LINE_CARD_TEXT

    @pytest.mark.parametrize("texts", [None, [], ["Cuenta Vista"], "Cuenta Corriente"])
    def test_none_when_absent(self, texts):
        """No listed product of that name (or a malformed read) is None."""
        assert web._pick_grid(texts, web._CHECKING_NAME) is None


class _GridsPage:
    """A dashboard whose product grids render after a few polls."""

    def __init__(self, reads):
        self.reads = list(reads)
        self.waits = 0

    def evaluate(self, script, *args):
        assert script == web._PRODUCT_GRIDS_JS
        return self.reads.pop(0) if len(self.reads) > 1 else self.reads[0]

    def wait_for_timeout(self, ms):
        self.waits += 1


def _ticking_clock(monkeypatch, step=0.5):
    """`time.monotonic` advancing `step` seconds per call."""
    clock = iter(x * step for x in range(100_000))
    monkeypatch.setattr(web.time, "monotonic", lambda: next(clock))


class TestReadOtherProducts:
    def test_waits_for_the_figures(self):
        """A card listed without its figures yet is polled until they land."""
        page = _GridsPage(
            [
                {"accounts": ["Cuenta Corriente\n00-000-00000-01"], "agreements": []},
                {"accounts": [_CHECKING_CARD_TEXT], "agreements": [_LINE_CARD_TEXT]},
            ]
        )
        warnings = []

        checking, line = web._read_other_products(page, warnings)

        assert present(checking).available == Decimal(999_999)
        assert present(line).available == Decimal(999_999)
        assert page.waits == 1
        assert warnings == []

    def test_a_late_second_card_is_waited_for(self, monkeypatch):
        """The línea rendering after the checking card is complete still lands."""
        _ticking_clock(monkeypatch)
        checking_only = {"accounts": [_CHECKING_CARD_TEXT], "agreements": [], "hasAgreements": True}
        page = _GridsPage(
            [
                checking_only,
                checking_only,
                {"accounts": [_CHECKING_CARD_TEXT], "agreements": [_LINE_CARD_TEXT]},
            ]
        )
        warnings = []

        checking, line = web._read_other_products(page, warnings)

        assert checking is not None and line is not None
        assert warnings == []

    def test_one_card_settles_without_waiting_out_the_backstop(self, monkeypatch):
        """A client with only a checking account is done after the settle window."""
        _ticking_clock(monkeypatch)
        page = _GridsPage([{"accounts": [_CHECKING_CARD_TEXT], "agreements": []}])
        warnings = []

        checking, line = web._read_other_products(page, warnings)

        assert checking is not None and line is None
        assert page.waits < web._OTHER_PRODUCTS_TIMEOUT_MS / web._TABLE_POLL_MS
        assert warnings == []

    def test_component_that_never_renders_a_card_warns(self, monkeypatch):
        """An agreements component left without a card is a warning, not silence."""
        _ticking_clock(monkeypatch)
        page = _GridsPage(
            [
                {
                    "accounts": [_CHECKING_CARD_TEXT],
                    "agreements": [],
                    "hasAccounts": True,
                    "hasAgreements": True,
                }
            ]
        )
        warnings = []

        checking, line = web._read_other_products(page, warnings)

        assert checking is not None and line is None
        assert warnings == ["Banco Falabella: the line of credit card never rendered"]

    def test_client_without_those_products_gets_none(self, monkeypatch):
        """Nothing listed (and no component) is None for both, after the backstop."""
        _ticking_clock(monkeypatch, step=5)
        page = _GridsPage([{"accounts": [], "agreements": []}])
        warnings = []

        assert web._read_other_products(page, warnings) == (None, None)
        assert warnings == []


class _LegacyViewPage:
    """A checking or línea detail answering scripted reads."""

    def __init__(self, reads):
        self.reads = list(reads)
        self.calls = []

    def evaluate(self, script, *args):
        self.calls.append(script)
        if script in (web._IDLE_MODAL_JS,):
            return False
        return self.reads.pop(0) if len(self.reads) > 1 else self.reads[0]

    def wait_for_timeout(self, ms):
        pass


class TestReadCheckingRows:
    def test_rows_once_the_table_renders(self):
        """The table's body rows come back as soon as it exists."""
        page = _LegacyViewPage(
            [
                {"found": False, "failed": False, "rows": []},
                {"found": True, "failed": False, "rows": [_cc_row()]},
            ]
        )

        assert web._read_checking_rows(page) == [_cc_row()]

    def test_movement_rows_beat_the_error_banner(self):
        """A table with movement rows counts even next to the error view."""
        page = _LegacyViewPage([{"found": True, "failed": True, "rows": [_cc_row()]}])

        assert web._read_checking_rows(page) == [_cc_row()]

    def test_error_banner_with_an_empty_table_is_not_loaded(self):
        """An empty table next to the error view is a failed load, not an empty account."""
        page = _LegacyViewPage(
            [{"found": True, "failed": True, "rows": [["No existen registros"]]}]
        )

        assert web._read_checking_rows(page) is None

    def test_empty_table_without_the_error_view_is_empty(self):
        """A clean "no records" table is a confirmed-empty account."""
        page = _LegacyViewPage(
            [{"found": True, "failed": False, "rows": [["No existen registros"]]}]
        )

        assert web._read_checking_rows(page) == [["No existen registros"]]

    def test_error_view_without_a_table_is_none(self):
        """The legacy error view with no table is a failed surface."""
        page = _LegacyViewPage([{"found": False, "failed": True, "rows": []}])

        assert web._read_checking_rows(page) is None

    def test_never_rendered_is_none(self, monkeypatch):
        """A view that never renders runs out its bounded wait."""
        clock = iter(range(0, 1000, 5))
        monkeypatch.setattr(web.time, "monotonic", lambda: next(clock))
        page = _LegacyViewPage([{"found": False, "failed": False, "rows": []}])

        assert web._read_checking_rows(page) is None


class TestReadLineRate:
    def test_field_text_is_read(self):
        """The rate field's own text is parsed first."""
        page = _LegacyViewPage([{"rate": "1,23 %", "text": ""}])

        assert web._read_line_rate(page) == Decimal("1.23")

    def test_falls_back_to_the_page_text(self):
        """Without the field id the labelled figure in the page text is used."""
        page = _LegacyViewPage([{"rate": None, "text": _LINE_DETAIL_TEXT}])

        assert web._read_line_rate(page) == Decimal("1.23")

    def test_zero_rate_is_a_rate(self):
        """A "0,00 %" field is a zero rate, not a miss that falls through."""
        page = _LegacyViewPage([{"rate": "0,00 %", "text": ""}])

        assert web._read_line_rate(page) == Decimal("0")


class _SessionPage:
    """An authenticated page whose browser dies once the checking table is polled.

    Answers "no" to every overlay probe, the línea rate on its detail, and an
    empty checking view; its `wait_for_timeout` raises (as Playwright does when
    the page or browser closes) after the checking table has been asked for.
    """

    url = "https://example.invalid/home"

    def __init__(self):
        self.checking_polled = False
        self.context = SimpleNamespace(
            expose_binding=lambda name, callback: None, add_init_script=lambda script: None
        )

    def on(self, event, handler):
        pass

    def evaluate(self, script, *args):
        if script == web._CHECKING_TABLE_JS:
            self.checking_polled = True
            return {"found": False, "failed": False, "rows": []}
        if script == web._LINE_RATE_JS:
            return {"rate": "1,23 %", "text": ""}
        return False

    def wait_for_timeout(self, ms):
        if self.checking_polled:
            raise RuntimeError("Target page, context or browser has been closed")


def _card_read_hearing_a_payload(bindings: dict):
    """A `_read_card_movements` stand-in whose page delivers one payload to the hook first."""

    def read_card(page, feed, warnings):
        bindings[web._WIRE_BINDING](None, json.dumps(_wire_payload(_wire_item())))
        return web.movements_from_rows([_row()], "unbilled"), RawStatement()

    return read_card


class TestReadSession:
    def test_checking_failure_never_costs_the_card(self, monkeypatch):
        """A browser error in the checking read is a warning; card and línea land."""
        card_movements = web.movements_from_rows([_row()], "unbilled")
        monkeypatch.setattr(web, "_wait_for_card_text", lambda page: _DASHBOARD_CARD_TEXT)
        monkeypatch.setattr(
            web,
            "_read_card_movements",
            lambda page, feed, warnings: (card_movements, RawStatement()),
        )
        monkeypatch.setattr(web, "_return_home", lambda page, home_url: True)
        monkeypatch.setattr(
            web,
            "_read_other_products",
            lambda page, warnings: (_checking(), _line(daily_rate_pct=None)),
        )
        monkeypatch.setattr(web, "_open_product", lambda page, component, name: True)

        session = web.read_session(_SessionPage())

        assert present(session.balance).available == Decimal(1_500_001)
        assert session.movements == card_movements
        assert session.checking == _checking()
        assert session.checking_movements == []
        assert present(session.line).daily_rate_pct == Decimal("1.23")
        assert session.warnings == [
            "Banco Falabella: reading the checking account detail failed (RuntimeError)"
        ]

    def test_dashboard_reread_failure_keeps_the_card(self, monkeypatch):
        """An error reading the other cards drops only them, with a warning."""
        monkeypatch.setattr(web, "_wait_for_card_text", lambda page: _DASHBOARD_CARD_TEXT)
        monkeypatch.setattr(
            web, "_read_card_movements", lambda page, feed, warnings: ([], RawStatement())
        )
        monkeypatch.setattr(web, "_return_home", lambda page, home_url: True)

        def boom(page, warnings):
            raise RuntimeError("page closed")

        monkeypatch.setattr(web, "_read_other_products", boom)

        session = web.read_session(_SessionPage())

        assert session.balance is not None
        assert (session.checking, session.line) == (None, None)
        assert session.warnings == [
            "Banco Falabella: reading the checking and line of credit cards failed (RuntimeError)"
        ]

    def test_card_rows_take_the_payload_heard_while_reading(self, monkeypatch):
        """A payload the hook hears during the card read lands on the card's rows."""
        page = _SessionPage()
        bindings: dict = {}
        page.context = SimpleNamespace(
            expose_binding=lambda name, callback: bindings.__setitem__(name, callback),
            add_init_script=lambda script: None,
        )
        monkeypatch.setattr(web, "_wait_for_card_text", lambda page: _DASHBOARD_CARD_TEXT)
        monkeypatch.setattr(web, "_read_card_movements", _card_read_hearing_a_payload(bindings))
        monkeypatch.setattr(web, "_return_home", lambda page, home_url: True)
        monkeypatch.setattr(web, "_read_other_products", lambda page, warnings: (None, None))

        session = web.read_session(page)

        (movement,) = session.movements
        assert (movement.accounting_date, movement.country) == (date(2025, 3, 17), "CHL")
        assert session.warnings == []


def _wire_item(
    occurred: str = "2025-03-15T00:00:00Z",
    posted: str | None = "2025-03-17",
    description: str = "COMPRA COMERCIO SINTETICO",
    amount: int = 12345,
    country: str | None = "CHL",
) -> dict[str, Any]:
    """One synthetic `/movements` payload item, shaped like the decrypted answer."""
    location: dict[str, Any] = {"commerce": {"code": 0}}
    if country is not None:
        location["country"] = country
    item: dict[str, Any] = {
        "transaction": {
            "transactionId": "T00000000000000000001",
            "description": description,
            "transactionAmount": amount,
            "transactionDate": occurred,
            "accountingDate": posted,
        },
        "ownership": {"ownershipId": "T"},
        "transactionLocation": location,
        "transactionType": {"code": "E", "description": "Debito a cuenta"},
        "transactionStatus": {"code": "N0"},
        "currency": {"code": 152, "description": "CLP"},
        "accountingActionType": {"code": "C", "description": "CARGO"},
        "movementType": "E",
    }
    return item


def _wire_payload(*items) -> dict:
    return {
        "status": "SUCCESS",
        "payload": {
            "transactions": list(items),
            "paginationInfo": {"limit": 20, "page": 1, "prev": None, "next": None},
        },
    }


class TestWireMovementsFromPayload:
    def test_reads_the_match_keys_and_the_extra_fields(self):
        """Date part of the timestamp, unsigned amount, accounting date and country."""
        rows = web.wire_movements_from_payload(_wire_payload(_wire_item(amount=-12345)))

        assert rows == [
            web.WireMovement(
                transaction_date=date(2025, 3, 15),
                description="COMPRA COMERCIO SINTETICO",
                amount=Decimal(12345),
                accounting_date=date(2025, 3, 17),
                country="CHL",
            )
        ]

    def test_missing_country_and_accounting_date_are_none(self):
        item = _wire_item(country=None, posted=None)

        (row,) = web.wire_movements_from_payload(_wire_payload(item))

        assert (row.accounting_date, row.country) == (None, None)

    @pytest.mark.parametrize(
        "broken",
        [
            {"transaction": {"transactionDate": "not-a-date", "transactionAmount": 1}},
            {"transaction": {"transactionDate": "2025-03-15", "transactionAmount": "1"}},
            {"transaction": {"transactionDate": "2025-03-15", "transactionAmount": True}},
            {"no-transaction": {}},
            "not-an-object",
        ],
    )
    def test_malformed_rows_are_skipped(self, broken):
        rows = web.wire_movements_from_payload(_wire_payload(broken, _wire_item()))

        assert [row.transaction_date for row in rows] == [date(2025, 3, 15)]

    @pytest.mark.parametrize("payload", [None, [], {"payload": None}, {"payload": {}}])
    def test_other_shapes_yield_nothing(self, payload):
        assert web.wire_movements_from_payload(payload) == []


class TestEnrichMovements:
    def _wire(self, *items):
        return web.wire_movements_from_payload(_wire_payload(*items))

    def test_matching_row_adds_accounting_date_and_country(self):
        movements = web.movements_from_rows([_row()], "unbilled")

        (movement,) = web.enrich_movements(movements, self._wire(_wire_item()))

        assert (movement.accounting_date, movement.country) == (date(2025, 3, 17), "CHL")
        assert movement.amount == Decimal(-12345)

    def test_a_credit_matches_its_unsigned_payload_amount(self):
        movements = web.movements_from_rows([_row(monto="$-12.345")], "unbilled")

        (movement,) = web.enrich_movements(movements, self._wire(_wire_item()))

        assert movement.amount == Decimal(12345)
        assert movement.accounting_date == date(2025, 3, 17)

    @pytest.mark.parametrize(
        "item",
        [
            _wire_item(occurred="2025-03-14T00:00:00Z"),
            _wire_item(amount=12346),
        ],
    )
    def test_no_match_leaves_the_row_as_read(self, item):
        movements = web.movements_from_rows([_row()], "unbilled")

        assert web.enrich_movements(movements, self._wire(item)) == movements

    def test_description_breaks_a_same_day_same_amount_tie(self):
        movements = web.movements_from_rows([_row()], "unbilled")
        wire = self._wire(
            _wire_item(description="OTRO COMERCIO SINTETICO", posted="2025-03-18"),
            _wire_item(description="Compra  comercio sintetico", posted="2025-03-17"),
        )

        (movement,) = web.enrich_movements(movements, wire)

        assert movement.accounting_date == date(2025, 3, 17)

    def test_an_unresolved_tie_adds_nothing(self):
        """Two candidates the description cannot tell apart, with different dates."""
        movements = web.movements_from_rows([_row(descripcion="RENAMED ON BILLING")], "unbilled")
        wire = self._wire(
            _wire_item(description="A", posted="2025-03-17"),
            _wire_item(description="B", posted="2025-03-18"),
        )

        (movement,) = web.enrich_movements(movements, wire)

        assert (movement.accounting_date, movement.country) == (None, None)

    def test_agreeing_candidates_still_enrich(self):
        """An installment purchase repeated in the payload carries one posting date."""
        movements = web.movements_from_rows([_row(descripcion="RENAMED ON BILLING")], "billed")
        wire = self._wire(_wire_item(description="A"), _wire_item(description="B"))

        (movement,) = web.enrich_movements(movements, wire)

        assert movement.accounting_date == date(2025, 3, 17)


class TestEnrichMovementsRepeats:
    def test_a_repeat_without_details_does_not_block_the_match(self):
        movements = web.movements_from_rows([_row()], "unbilled")
        wire = web.wire_movements_from_payload(
            _wire_payload(_wire_item(posted=None, country=None), _wire_item())
        )

        (movement,) = web.enrich_movements(movements, wire)

        assert (movement.accounting_date, movement.country) == (date(2025, 3, 17), "CHL")

    def test_an_overlong_country_is_dropped(self):
        (row,) = web.wire_movements_from_payload(_wire_payload(_wire_item(country="X" * 300)))

        assert row.country is None


class _BindingContext:
    def __init__(self):
        self.bindings: dict = {}
        self.scripts: list[str] = []

    def expose_binding(self, name, callback):
        self.bindings[name] = callback

    def add_init_script(self, script):
        self.scripts.append(script)


class _BindingPage:
    def __init__(self):
        self.context = _BindingContext()
        self.evaluated: list[str] = []

    def evaluate(self, script, *args):
        self.evaluated.append(script)


class TestWireFeed:
    def test_attach_installs_the_hook_now_and_on_later_documents(self):
        page = _BindingPage()
        feed = web._WireFeed()

        feed.attach(page, [])

        assert set(page.context.bindings) == {web._WIRE_BINDING}
        assert page.context.scripts == [web._WIRE_CAPTURE_JS]
        assert page.evaluated == [web._WIRE_CAPTURE_JS]

    def test_payloads_reach_the_feed_through_the_binding(self):
        page = _BindingPage()
        feed = web._WireFeed()
        feed.attach(page, [])
        callback = page.context.bindings[web._WIRE_BINDING]

        callback(None, json.dumps(_wire_payload(_wire_item())))
        callback(None, "{not json")

        assert [row.accounting_date for row in feed.movements] == [date(2025, 3, 17)]

    def test_a_failed_attach_is_a_warning(self):
        feed = web._WireFeed()
        warnings: list[str] = []

        feed.attach(SimpleNamespace(), warnings)

        assert feed.movements == []
        assert warnings == [web._WIRE_ATTACH_WARNING]


@dataclasses.dataclass
class _FetchCalls:
    """How often the faked `fetch_session` ran, and its `headless` per call."""

    n: int = 0
    headless: list[bool] = dataclasses.field(default_factory=list)


class TestScraperLegs:
    def setup_method(self):
        self.scraper = BancoFalabellaScraper()

    def _install(self, monkeypatch, result=None, exc=None):
        calls = _FetchCalls()

        async def fake_fetch_session(rut, password, *, headless=True):
            calls.n += 1
            calls.headless.append(headless)
            if exc is not None:
                raise exc
            return result

        monkeypatch.setattr(mod, "fetch_session", fake_fetch_session)
        return calls

    def test_one_drive_feeds_both_legs(self, monkeypatch):
        """Transactions then products log in exactly once."""
        calls = self._install(monkeypatch, result=_session())

        transactions = asyncio.run(self.scraper.scrape_transactions())
        products = asyncio.run(self.scraper.scrape_products())

        assert calls.n == 1
        assert len(transactions) == 2
        assert len(products.products) == 1

    def test_product_is_the_singleton_credit_card(self, monkeypatch):
        """The card is a singleton CLP credit_card with its cupos and last4."""
        self._install(monkeypatch, result=_session())

        asyncio.run(self.scraper.scrape_transactions())
        product = asyncio.run(self.scraper.scrape_products()).products[0]

        assert (product.institution, product.kind, product.currency) == (
            "banco_falabella",
            "credit_card",
            "CLP",
        )
        assert product.external_ref is None
        assert product.name == "CMR Mastercard"
        metrics = metrics_as(product, CreditCardMetrics)
        attributes = attributes_as(product, CreditCardAttributes)
        assert metrics.available == 1_500_001
        assert metrics.limit == 2_500_000
        assert metrics.owed == 999_999
        assert attributes.last4 == "1234"
        assert attributes.brand == "Mastercard"

    def test_transactions_land_on_the_card(self, monkeypatch):
        """Every transaction matches the singleton and is signed."""
        self._install(monkeypatch, result=_session())

        charge, _ = asyncio.run(self.scraper.scrape_transactions())

        assert (charge.institution, charge.product_kind, charge.currency) == (
            "banco_falabella",
            "credit_card",
            "CLP",
        )
        assert charge.amount == Decimal(-12_345)
        assert charge.description == "COMPRA COMERCIO SINTETICO"

    def test_scheduled_month_on_every_transaction(self, monkeypatch):
        """scheduled_month is the first of each movement's occurrence month."""
        self._install(monkeypatch, result=_session())

        transactions = asyncio.run(self.scraper.scrape_transactions())

        assert all(t.scheduled_month is not None for t in transactions)
        assert transactions[0].scheduled_month == date(2025, 3, 1)

    def test_dedup_across_legs(self, monkeypatch):
        """A purchase in both the unbilled and billed tabs is written once."""
        movements = web.movements_from_rows([_row()], "unbilled") + web.movements_from_rows(
            [_row(descripcion="COMERCIO SINTETICO (FACTURADO)", cuotas="02/12")], "billed"
        )
        self._install(monkeypatch, result=_session(movements=movements))

        transactions = asyncio.run(self.scraper.scrape_transactions())

        assert len(transactions) == 1

    def test_each_tab_reports_its_billing_status(self, monkeypatch):
        closing = date(2025, 3, 20)
        movements = web.movements_from_rows([_row()], "unbilled") + web.movements_from_rows(
            [_row(fecha="08/03/2025")], "billed", closing
        )
        self._install(monkeypatch, result=_session(movements=movements))

        unbilled, billed = asyncio.run(self.scraper.scrape_transactions())

        assert (unbilled.billing_status, unbilled.statement_date) == ("unbilled", None)
        assert (billed.billing_status, billed.statement_date) == ("billed", closing)

    def test_a_row_of_unknown_tab_reports_no_status(self, monkeypatch):
        self._install(monkeypatch, result=_session(movements=web.movements_from_rows([_row()])))

        (txn,) = asyncio.run(self.scraper.scrape_transactions())

        assert (txn.billing_status, txn.statement_date) == (None, None)

    @pytest.mark.parametrize("billed_first", [True, False], ids=["billed-first", "unbilled-first"])
    def test_a_purchase_on_both_tabs_keeps_its_billed_copy(self, monkeypatch, billed_first):
        """Whatever the read order, the one row written is the billed one."""
        closing = date(2025, 3, 20)
        unbilled = web.movements_from_rows([_row()], "unbilled")
        billed = web.movements_from_rows(
            [_row(descripcion="COMERCIO SINTETICO (FACTURADO)", cuotas="02/12")], "billed", closing
        )
        other = web.movements_from_rows([_row(fecha="08/03/2025")], "unbilled")
        movements = (billed + unbilled if billed_first else unbilled + billed) + other
        self._install(monkeypatch, result=_session(movements=movements))

        first, second = asyncio.run(self.scraper.scrape_transactions())

        # A "02/12" installment: billed, but its first statement was earlier.
        assert (first.billing_status, first.statement_date) == ("billed", None)
        assert first.description == "COMERCIO SINTETICO (FACTURADO)"
        assert first.external_id == external_id_for(unbilled[0])
        assert second.billing_status == "unbilled"

    def test_the_statement_reaches_the_card(self, monkeypatch):
        statement = RawStatement(
            statement_date=date(2025, 3, 20),
            billed_amount=Decimal(1_000_000),
            payment_due_date=date(2025, 4, 5),
            minimum_payment=Decimal(999_999),
            next_statement_date=date(2025, 4, 20),
        )
        self._install(monkeypatch, result=_session(statement=statement))

        asyncio.run(self.scraper.scrape_transactions())
        (card,) = asyncio.run(self.scraper.scrape_products()).products

        metrics = metrics_as(card, CreditCardMetrics)
        attributes = attributes_as(card, CreditCardAttributes)
        assert metrics.statement_date == date(2025, 3, 20)
        assert metrics.next_statement_date == date(2025, 4, 20)
        assert metrics.payment_due_date == date(2025, 4, 5)
        assert metrics.billed_amount == 1_000_000
        assert metrics.minimum_payment == 999_999
        assert (attributes.statement_day, attributes.due_day) == (20, 5)
        # The cupo figures and card identity are untouched.
        assert metrics.available == 1_500_001
        assert attributes.last4 == "1234"

    def test_a_partial_statement_fills_only_what_was_read(self, monkeypatch):
        statement = RawStatement(statement_date=date(2025, 3, 20))
        self._install(monkeypatch, result=_session(statement=statement))

        asyncio.run(self.scraper.scrape_transactions())
        (card,) = asyncio.run(self.scraper.scrape_products()).products

        metrics = metrics_as(card, CreditCardMetrics)
        attributes = attributes_as(card, CreditCardAttributes)
        assert metrics.statement_date == date(2025, 3, 20)
        assert metrics.payment_due_date is None
        assert metrics.billed_amount is None
        assert (attributes.statement_day, attributes.due_day) == (20, None)

    def test_no_statement_leaves_the_card_without_one(self, monkeypatch):
        self._install(monkeypatch, result=_session())

        asyncio.run(self.scraper.scrape_transactions())
        (card,) = asyncio.run(self.scraper.scrape_products()).products

        metrics = metrics_as(card, CreditCardMetrics)
        attributes = attributes_as(card, CreditCardAttributes)
        assert metrics.statement_date is None
        assert metrics.billed_amount is None
        assert (attributes.statement_day, attributes.due_day) == (None, None)

    def test_products_alone_drives_once(self, monkeypatch):
        """Called on its own, the products leg logs in itself."""
        calls = self._install(monkeypatch, result=_session(warnings=["w"]))

        products = asyncio.run(self.scraper.scrape_products())

        assert calls.n == 1
        assert products.warnings == ["w"]

    def test_cache_resets_between_cycles(self, monkeypatch):
        """Each cycle logs in once, never reusing the previous cycle's data."""
        calls = self._install(monkeypatch, result=_session())

        for _ in range(2):
            asyncio.run(self.scraper.scrape_transactions())
            asyncio.run(self.scraper.scrape_products())

        assert calls.n == 2

    def test_failed_login_not_retried_by_products(self, monkeypatch):
        """The products leg re-raises the cached error without a second login."""
        calls = self._install(monkeypatch, exc=BancoFalabellaLoginError("login"))

        with pytest.raises(BancoFalabellaLoginError):
            asyncio.run(self.scraper.scrape_transactions())
        with pytest.raises(BancoFalabellaLoginError):
            asyncio.run(self.scraper.scrape_products())

        assert calls.n == 1

    def test_partial_coverage_reaches_products_warnings(self, monkeypatch):
        """A surface that failed in the transactions drive surfaces as a warning."""
        warning = "Banco Falabella: unbilled movements surface never loaded"
        self._install(monkeypatch, result=_session(movements=[], warnings=[warning]))

        transactions = asyncio.run(self.scraper.scrape_transactions())
        products = asyncio.run(self.scraper.scrape_products())

        assert transactions == []
        assert len(products.products) == 1
        assert products.warnings == [warning]

    def test_three_products_each_a_singleton_of_its_kind(self, monkeypatch):
        """Card, checking and línea are CLP singletons of three distinct kinds."""
        self._install(monkeypatch, result=_session(checking=_checking(), line=_line()))

        asyncio.run(self.scraper.scrape_transactions())
        products = asyncio.run(self.scraper.scrape_products()).products

        assert [(p.kind, p.currency, p.external_ref) for p in products] == [
            ("credit_card", "CLP", None),
            ("checking", "CLP", None),
            ("line_of_credit", "CLP", None),
        ]

    def test_card_product_unchanged_by_the_new_products(self, monkeypatch):
        """The CMR card emits exactly as before, so it keeps matching its stored row."""
        self._install(monkeypatch, result=_session())
        alone = asyncio.run(self.scraper.scrape_products()).products
        self._install(monkeypatch, result=_session(checking=_checking(), line=_line()))
        together = asyncio.run(self.scraper.scrape_products()).products

        assert alone == [together[0]]

    def test_checking_product(self, monkeypatch):
        """The checking balance, accounting balance and account number map through."""
        self._install(monkeypatch, result=_session(checking=_checking()))

        product = asyncio.run(self.scraper.scrape_products()).products[1]

        assert product.kind == "checking"
        assert product.name == "Cuenta Corriente"
        metrics = metrics_as(product, CheckingMetrics)
        attributes = attributes_as(product, CheckingAttributes)
        assert metrics.balance == 999_999
        assert metrics.accounting_balance == 1_000_000
        assert attributes.account_number == "00-000-00000-01"

    def test_line_product(self, monkeypatch):
        """The línea cupos map through and the daily rate stays as quoted."""
        self._install(monkeypatch, result=_session(line=_line()))

        product = asyncio.run(self.scraper.scrape_products()).products[1]

        assert product.kind == "line_of_credit"
        assert product.name == "Línea de Crédito"
        metrics = metrics_as(product, LineOfCreditMetrics)
        attributes = attributes_as(product, LineOfCreditAttributes)
        assert (metrics.available, metrics.limit, metrics.owed) == (
            999_999,
            2_500_000,
            1_000_000,
        )
        assert attributes.daily_interest_rate_pct == 1.23
        assert attributes.interest_rate_pct is None

    def test_line_without_its_rate_still_emits(self, monkeypatch):
        """A línea whose detail was not read keeps its balances; the rate is None."""
        self._install(monkeypatch, result=_session(line=_line(daily_rate_pct=None)))

        product = asyncio.run(self.scraper.scrape_products()).products[1]

        metrics = metrics_as(product, LineOfCreditMetrics)
        attributes = attributes_as(product, LineOfCreditAttributes)
        assert metrics.available == 999_999
        assert attributes.daily_interest_rate_pct is None

    @pytest.mark.parametrize(
        "overrides",
        [
            pytest.param({"checking": _checking(available=None)}, id="checking"),
            pytest.param({"line": _line(available=None)}, id="line"),
        ],
    )
    def test_product_without_available_is_not_emitted(self, monkeypatch, overrides):
        """A checking or línea card without its headline figure emits nothing."""
        self._install(monkeypatch, result=_session(**overrides))

        products = asyncio.run(self.scraper.scrape_products()).products

        assert [p.kind for p in products] == ["credit_card"]

    def test_checking_transactions_land_on_the_checking_product(self, monkeypatch):
        """Checking movements are signed checking transactions; card ones stay on the card."""
        checking_movements = web.checking_movements_from_rows(
            [_cc_row(), _cc_row(cargo="$ 999.999", abono="", saldo="$ 1.234.567")]
        )
        self._install(monkeypatch, result=_session(checking_movements=checking_movements))

        transactions = asyncio.run(self.scraper.scrape_transactions())

        kinds = [t.product_kind for t in transactions]
        assert kinds == ["credit_card", "credit_card", "checking", "checking"]
        abono, cargo = transactions[2:]
        assert (abono.currency, abono.amount, abono.product_external_ref) == (
            "CLP",
            Decimal(1_000_000),
            None,
        )
        assert cargo.amount == Decimal(-999_999)
        assert abono.external_id.startswith("bfal_cc_")
        assert abono.scheduled_month == date(2025, 3, 1)
        assert abono.accounting_date is None

    def test_no_balance_emits_no_product(self, monkeypatch):
        """Without a parseable available cupo the products leg is empty, with a warning."""
        warning = "Banco Falabella: the card available cupo did not parse"
        self._install(monkeypatch, result=_session(balance=None, movements=[], warnings=[warning]))

        products = asyncio.run(self.scraper.scrape_products())

        assert products.products == []
        assert products.warnings == [warning]

    @pytest.mark.parametrize(
        ("value", "expected"),
        [
            pytest.param(None, True, id="unset"),
            pytest.param("1", True, id="one"),
            pytest.param("0", False, id="zero"),
            pytest.param("false", False, id="false"),
        ],
    )
    def test_headless_env(self, monkeypatch, value, expected):
        """BANCO_FALABELLA_HEADLESS=0 turns the browser visible; headless otherwise."""
        if value is None:
            monkeypatch.delenv("BANCO_FALABELLA_HEADLESS", raising=False)
        else:
            monkeypatch.setenv("BANCO_FALABELLA_HEADLESS", value)
        calls = self._install(monkeypatch, result=_session())

        asyncio.run(BancoFalabellaScraper().scrape_transactions())

        assert calls.headless == [expected]


class TestEnrichedTransactions:
    def _install(self, monkeypatch, session: FalabellaSession) -> None:
        async def fake_fetch_session(rut, password, *, headless=True):
            return session

        monkeypatch.setattr(mod, "fetch_session", fake_fetch_session)

    def test_accounting_date_and_country_reach_the_transaction(self, monkeypatch):
        movement = dataclasses.replace(
            web.movements_from_rows([_row()], "unbilled")[0],
            accounting_date=date(2025, 3, 17),
            country="CHL",
        )
        self._install(monkeypatch, _session(movements=[movement]))

        (transaction,) = asyncio.run(BancoFalabellaScraper().scrape_transactions())

        assert transaction.accounting_date == date(2025, 3, 17)
        assert present(transaction.location).country == "CHL"
        assert transaction.external_id == external_id_for(web.movements_from_rows([_row()])[0])

    def test_unmatched_rows_carry_neither(self, monkeypatch):
        self._install(monkeypatch, _session())

        transactions = asyncio.run(BancoFalabellaScraper().scrape_transactions())

        assert {(t.accounting_date, t.location) for t in transactions} == {(None, None)}


class _OkBox:
    """A login control that is always visible and clickable."""

    def __init__(self):
        self.first = self

    def wait_for(self, **kwargs):
        pass

    def click(self, timeout=0):
        pass

    def count(self):
        return 1

    def press_sequentially(self, text, delay=0):
        pass


class _FailBox(_OkBox):
    def press_sequentially(self, text, delay=0):
        raise RuntimeError(f"failed typing {text!r}")


class _LoginFakePage:
    """A public page whose clave input fails typing (to check message hygiene)."""

    url = web.HOME_URL

    def goto(self, *args, **kwargs):
        pass

    def get_by_role(self, role, name=None, exact=False):
        pattern = (getattr(name, "pattern", None) or "").lower()
        if role == "textbox" and "clave" in pattern:
            return _FailBox()
        return _OkBox()

    def get_by_text(self, *args, **kwargs):
        return _OkBox()

    def locator(self, *args, **kwargs):
        return _OkBox()


class TestSecretsNeverSurface:
    def test_login_failure_drops_the_typed_credentials(self):
        """A Playwright error quoting the clave or RUT never reaches the run record."""
        with pytest.raises(BancoFalabellaLoginError) as info:
            web._login(_LoginFakePage(), "00.000.000-0", "synthetic-password")

        assert "synthetic-password" not in str(info.value)
        assert "00.000.000-0" not in str(info.value)
        assert info.value.__cause__ is None
        assert info.value.__suppress_context__


class _MissingBox(_OkBox):
    """A login control that never becomes visible."""

    def wait_for(self, **kwargs):
        raise TimeoutError("synthetic timeout")


class _MissingFieldPage(_LoginFakePage):
    """A public page whose RUT box, clave box, or both never show up."""

    url = "https://www.bancofalabella.cl/?synthetic=state"

    def __init__(self, missing: set[str]):
        self.missing = missing

    def _box(self, text: str):
        text = text.lower()
        if "rut" in text and "rut" in self.missing:
            return _MissingBox()
        if any(k in text for k in ("clave", "password", "dígitos")) and "clave" in self.missing:
            return _MissingBox()
        return _OkBox()

    def get_by_role(self, role, name=None, exact=False):
        return self._box(getattr(name, "pattern", None) or "")

    def locator(self, selector, *args, **kwargs):
        return self._box(selector)


class TestLoginDiagnostics:
    @pytest.mark.parametrize(
        ("missing", "named"),
        [({"rut"}, "missing RUT box"), ({"clave"}, "missing clave box")],
    )
    def test_missing_field_is_named_with_the_tab_location(self, missing, named):
        page = _MissingFieldPage(missing)

        with pytest.raises(BancoFalabellaLoginError) as info:
            web._login(page, "00.000.000-0", "synthetic-password")

        message = str(info.value)
        assert message == (
            f"Banco Falabella login form did not load: {named} "
            "(stage: login; at www.bancofalabella.cl/)"
        )
        assert "?" not in message

    def test_both_missing_fields_are_named(self):
        page = _MissingFieldPage({"rut", "clave"})

        with pytest.raises(BancoFalabellaLoginError) as info:
            web._login(page, "00.000.000-0", "synthetic-password")

        assert "missing RUT box and clave box" in str(info.value)

    def test_login_error_is_a_shared_login_error(self):
        error = BancoFalabellaLoginError("synthetic", stage="login")

        assert isinstance(error, LoginError)
        assert isinstance(error, ScraperError)
        assert isinstance(error, web.BancoFalabellaError)


class _FakePlaywright:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class TestSessionFailureSnapshot:
    def _install(self, monkeypatch, *, login=None, read=None):
        """Fake the browser so `_session_sync` runs without one; return the call log."""
        calls: list[tuple] = []
        page = SimpleNamespace(url="https://www.bancofalabella.cl/?synthetic=1")
        context = SimpleNamespace(add_init_script=lambda script: None, new_page=lambda: page)
        browser = SimpleNamespace(
            version="141.0.0.0",
            new_context=lambda **kwargs: context,
            close=lambda: calls.append(("close",)),
        )
        monkeypatch.setattr("playwright.sync_api.sync_playwright", lambda: _FakePlaywright())
        monkeypatch.setattr(web, "_launch_browser", lambda playwright, headless: browser)
        monkeypatch.setattr(web, "_login", login or (lambda page, rut, password: None))
        monkeypatch.setattr(web, "read_session", read or (lambda page: _session()))
        monkeypatch.setattr(web, "_logout", lambda page: calls.append(("logout",)))
        monkeypatch.setattr(
            web,
            "save_failure_snapshot",
            lambda page, institution, stage: calls.append(("snapshot", institution, stage)),
        )
        return calls

    def test_login_failure_snapshots_the_login_stage(self, monkeypatch):
        def login(page, rut, password):
            raise BancoFalabellaLoginError("Banco Falabella login form did not load")

        calls = self._install(monkeypatch, login=login)

        with pytest.raises(BancoFalabellaLoginError) as info:
            web._session_sync("00.000.000-0", "synthetic-password", True)

        assert calls == [("snapshot", "banco_falabella", "login"), ("close",)]
        assert info.value.stage == "login"

    def test_session_error_snapshots_before_logout_with_the_session_stage(self, monkeypatch):
        def read(page):
            raise web.BancoFalabellaError("Banco Falabella synthetic session error")

        calls = self._install(monkeypatch, read=read)

        with pytest.raises(web.BancoFalabellaError) as info:
            web._session_sync("00.000.000-0", "synthetic-password", True)

        assert calls == [("snapshot", "banco_falabella", "session"), ("logout",), ("close",)]
        assert info.value.stage == "session"

    def test_crash_snapshots_before_logout_and_records_only_the_type(self, monkeypatch, caplog):
        def read(page):
            raise ValueError("synthetic raw playwright text https://example.test/?token=x")

        calls = self._install(monkeypatch, read=read)

        with pytest.raises(web.BancoFalabellaError) as info:
            web._session_sync("00.000.000-0", "synthetic-password", True)

        assert calls == [("snapshot", "banco_falabella", "session"), ("logout",), ("close",)]
        assert str(info.value) == (
            "Banco Falabella session failed (ValueError) "
            "(stage: session; at www.bancofalabella.cl/)"
        )
        assert info.value.__cause__ is None and info.value.__suppress_context__
        crash = [r for r in caplog.records if "unexpected ValueError" in r.getMessage()]
        assert crash and crash[0].levelname == "WARNING" and crash[0].exc_info

    def test_launch_failure_takes_no_snapshot(self, monkeypatch):
        calls = self._install(monkeypatch)

        def launch(playwright, headless):
            raise RuntimeError("synthetic launch failure")

        monkeypatch.setattr(web, "_launch_browser", launch)

        with pytest.raises(web.BancoFalabellaError) as info:
            web._session_sync("00.000.000-0", "synthetic-password", True)

        assert calls == []
        assert str(info.value) == "Banco Falabella session failed (RuntimeError) (stage: launch)"

    def test_success_takes_no_snapshot_and_logs_out(self, monkeypatch):
        calls = self._install(monkeypatch)

        web._session_sync("00.000.000-0", "synthetic-password", True)

        assert calls == [("logout",), ("close",)]


class TestUserAgent:
    @pytest.mark.parametrize(
        ("platform", "os_token"),
        [
            ("darwin", "Macintosh; Intel Mac OS X 10_15_7"),
            ("linux", "X11; Linux x86_64"),
            ("win32", "Windows NT 10.0; Win64; x64"),
            ("freebsd14", "X11; Linux x86_64"),
        ],
    )
    def test_matches_running_engine_and_host(self, platform, os_token):
        """The UA keeps the engine's major version and host OS, without "Headless"."""
        ua = web.user_agent_for("141.0.7390.37", platform)

        assert f"({os_token})" in ua
        assert "Chrome/141.0.0.0" in ua
        assert "Headless" not in ua


class _NoMatch:
    """A locator that matches nothing, so `_click_text` falls back to its JS."""

    @property
    def first(self):
        return self

    def count(self):
        return 0


class _SurfacePage:
    """A page with scripted movements-table reads, on a fake clock (no browser)."""

    def __init__(
        self, reads, empty_state=False, backdrop=False, retry_shown=False, retry_lands=True
    ):
        self.reads = list(reads)
        self.empty_state = empty_state
        self.backdrop = backdrop
        self.retry_shown = retry_shown
        self.retry_lands = retry_lands
        self.clock = 0.0
        self.scripts = []
        self.clicks = []

    def evaluate(self, script, *args):
        self.scripts.append(script)
        if script is web._MOVEMENTS_ROWS_JS:
            return self.reads.pop(0) if len(self.reads) > 1 else self.reads[0]
        if script is web._EMPTY_STATE_JS:
            return self.empty_state
        if script is web._RETRY_SHOWN_JS:
            return self.retry_shown
        if script is web._DISMISS_OVERLAY_JS:
            return self.backdrop
        if script is web._CLICK_TEXT_JS:
            self.clicks.append(args[0])
        if script is web._CLICK_RETRY_JS:
            self.clicks.append("Reintentar")
            return self.retry_lands
        return False

    def get_by_text(self, *args, **kwargs):
        return _NoMatch()

    def get_by_role(self, *args, **kwargs):
        return _NoMatch()

    def wait_for_timeout(self, ms):
        self.clock += ms / 1000


def _table(*rows):
    return {"found": True, "rows": [list(row) for row in rows]}


_NO_TABLE = {"found": False, "rows": []}


class _ScriptedFeed(web._MovementsFeed):
    """A movements feed whose load state is scripted per poll (the last one sticks)."""

    def __init__(self, states: list[str | None]) -> None:
        super().__init__()
        self.states = list(states)

    def mark(self) -> int:
        return 0

    def state(self, since: int) -> str | None:
        return self.states.pop(0) if len(self.states) > 1 else self.states[0]


class TestReadSurface:
    def _read(self, monkeypatch, page, states, previous=None):
        monkeypatch.setattr(web, "time", SimpleNamespace(monotonic=lambda: page.clock))
        return web._read_surface(page, web._BILLED_TAB, _ScriptedFeed(states), previous)

    def test_rows_are_returned(self, monkeypatch):
        """A table with rows is read on the first poll."""
        page = _SurfacePage([_table(_row())])

        assert self._read(monkeypatch, page, [None]) == [_row()]

    def test_late_rows_beat_an_early_empty_table(self, monkeypatch):
        """A header-only table that fills in a poll later is not filed as empty."""
        page = _SurfacePage([_table(), _table(_row())])

        assert self._read(monkeypatch, page, [web._LOAD_DONE]) == [_row()]

    def test_empty_table_counts_once_its_load_answered(self, monkeypatch):
        """A header-only table after the load answered, held, is a confirmed empty tab."""
        page = _SurfacePage([_table()])

        result = self._read(monkeypatch, page, [web._LOAD_DONE])

        assert result == []
        assert page.scripts.count(web._MOVEMENTS_ROWS_JS) == web._EMPTY_CONFIRM_POLLS

    def test_empty_state_message_counts_once_its_load_answered(self, monkeypatch):
        """No table plus the component's "no movements" message is an empty tab."""
        page = _SurfacePage([_NO_TABLE], empty_state=True)

        assert self._read(monkeypatch, page, [web._LOAD_DONE]) == []

    @pytest.mark.parametrize(
        "previous",
        [
            pytest.param(None, id="first-load"),
            pytest.param([], id="stale-empty-table-from-the-other-tab"),
        ],
    )
    def test_empty_looking_table_during_the_load_is_not_empty(self, monkeypatch, previous):
        """Header-only table and "no movements" art while the load runs wait for its rows."""
        polls = web._EMPTY_CONFIRM_POLLS * 4
        page = _SurfacePage([_table()] * polls + [_table(_row())], empty_state=True)

        result = self._read(monkeypatch, page, [None] * polls, previous=previous)

        assert result == [_row()]

    def test_failed_load_is_retried_not_filed_empty(self, monkeypatch):
        """The header-only table a failed load leaves is retried via Reintentar."""
        page = _SurfacePage([_table(), _table(), _table(_row())], retry_shown=True)

        result = self._read(monkeypatch, page, [web._LOAD_FAILED, None])

        assert result == [_row()]
        assert page.clicks.count("Reintentar") == 1

    def test_load_that_keeps_failing_is_none(self, monkeypatch):
        """A tab whose every load fails is None (a warning upstream), never empty."""
        page = _SurfacePage([_table()], retry_shown=True)

        result = self._read(monkeypatch, page, [web._LOAD_FAILED])

        assert result is None
        assert page.clicks.count("Reintentar") == web._FAILED_LOAD_RETRIES

    def test_failed_step_without_an_error_view_keeps_waiting(self, monkeypatch):
        """A failed step the component rides out is neither retried nor empty."""
        page = _SurfacePage([_table()] * 3 + [_table(_row())])

        result = self._read(monkeypatch, page, [web._LOAD_FAILED] * 3 + [None])

        assert result == [_row()]
        assert "Reintentar" not in page.clicks

    def test_error_view_behind_a_2xx_is_not_empty(self, monkeypatch):
        """A header-only table next to Reintentar is a failure even if the call said 2xx."""
        page = _SurfacePage([_table()], retry_shown=True)

        result = self._read(monkeypatch, page, [web._LOAD_DONE])

        assert result is None

    def test_hung_load_runs_out_its_budgets(self, monkeypatch):
        """A load that never answers is retried once per budget, then None."""
        page = _SurfacePage([_table()])

        result = self._read(monkeypatch, page, [None])

        assert result is None
        assert page.clicks.count("Reintentar") == len(web._RENDER_TIMEOUTS_MS) - 1

    def test_previous_tab_rows_are_ignored(self, monkeypatch):
        """Rows still showing from the other tab are skipped until the new ones load."""
        stale = _row(descripcion="COMERCIO SINTETICO ANTERIOR")
        page = _SurfacePage([_table(stale), _table(stale), _table(_row())])

        assert self._read(monkeypatch, page, [None], previous=[stale]) == [_row()]

    def test_never_rendered_is_none(self, monkeypatch):
        """A surface with no table and no empty message is None (a warning upstream)."""
        page = _SurfacePage([_NO_TABLE])

        assert self._read(monkeypatch, page, [None]) is None


class _Request:
    """A Playwright request stand-in (hashable by identity, like the real one)."""

    def __init__(self, path, method="POST"):
        self.url = f"https://bff.example.invalid{path}"
        self.method = method


_CARD_CALL = "/movement-cc/v2.0/credit-card"
_MOVEMENTS_CALL = "/movement-cc/v2.0/credit-card/movements"


def _answer(feed, path, status=200, method="POST"):
    request = _Request(path, method)
    feed.on_request(request)
    feed.on_response(SimpleNamespace(request=request, status=status))
    feed.on_request_finished(request)


class _ChainPage(_SurfacePage):
    """A surface page whose Reintentar click starts a new load on the real feed.

    The error view lingers until the next poll; then the new load's request
    goes out, and its 2xx answer on the poll after, as the component's fetch
    does after a click.
    """

    def __init__(self, reads, feed, retry_shown=False):
        super().__init__(reads, retry_shown=retry_shown)
        self.feed = feed
        self.scheduled = []

    def evaluate(self, script, *args):
        if script is web._CLICK_RETRY_JS:
            request = _Request(_MOVEMENTS_CALL)
            self.scheduled += [
                lambda: (setattr(self, "retry_shown", False), self.feed.on_request(request)),
                lambda: (
                    self.feed.on_response(SimpleNamespace(request=request, status=200)),
                    self.feed.on_request_finished(request),
                ),
            ]
        return super().evaluate(script, *args)

    def wait_for_timeout(self, ms):
        super().wait_for_timeout(ms)
        if self.scheduled:
            self.scheduled.pop(0)()


class TestReadSurfaceWithTheFeed:
    def _read(self, monkeypatch, page, feed, since=None):
        monkeypatch.setattr(web, "time", SimpleNamespace(monotonic=lambda: page.clock))
        return web._read_surface(page, web._UNBILLED_TAB, feed, since=since)

    def test_retried_load_is_judged_on_its_own_answer(self, monkeypatch):
        """After Reintentar, the earlier failure and its lingering view no longer count."""
        feed = web._MovementsFeed()
        since = feed.mark()
        _answer(feed, _MOVEMENTS_CALL, 500)
        page = _ChainPage([_table()], feed, retry_shown=True)

        result = self._read(monkeypatch, page, feed, since=since)

        assert result == []
        assert page.clicks.count("Reintentar") == 1

    def test_load_answered_before_the_read_counts_from_the_callers_mark(self, monkeypatch):
        """The unbilled load that answered while the card detail opened is not missed."""
        feed = web._MovementsFeed()
        since = feed.mark()
        _answer(feed, _MOVEMENTS_CALL)
        page = _ChainPage([_table()], feed)

        result = self._read(monkeypatch, page, feed, since=since)

        assert result == []
        assert "Reintentar" not in page.clicks

    def test_slow_load_still_counts_when_no_reintentar_showed(self, monkeypatch):
        """A load that outlives its budget, with no Reintentar to click, may still answer."""
        feed = web._MovementsFeed()
        since = feed.mark()
        slow = _Request(_MOVEMENTS_CALL)
        feed.on_request(slow)
        page = _SlowAnswerPage([_table()], feed, slow, answer_at_s=15)

        result = self._read(monkeypatch, page, feed, since=since)

        assert result == []


class _SlowAnswerPage(_SurfacePage):
    """A surface page with no Reintentar control whose pending call answers 2xx late."""

    def __init__(self, reads, feed, request, answer_at_s):
        super().__init__(reads, retry_lands=False)
        self.feed = feed
        self.request = request
        self.answer_at_s = answer_at_s

    def wait_for_timeout(self, ms):
        super().wait_for_timeout(ms)
        if self.request is not None and self.clock >= self.answer_at_s:
            self.feed.on_response(SimpleNamespace(request=self.request, status=200))
            self.feed.on_request_finished(self.request)
            self.request = None


class TestMovementsFeed:
    def test_load_is_done_once_movements_answers(self):
        """A chain that ends in a 2xx /movements call is a finished load."""
        feed = web._MovementsFeed()

        _answer(feed, _CARD_CALL)
        _answer(feed, _MOVEMENTS_CALL)

        assert feed.state(0) == web._LOAD_DONE

    def test_load_is_under_way_mid_chain(self):
        """A settled earlier step, with nothing pending, is no outcome yet."""
        feed = web._MovementsFeed()

        _answer(feed, _CARD_CALL)

        assert feed.state(0) is None

    def test_load_is_under_way_while_a_call_is_pending(self):
        """A /movements call that has not finished yet is no outcome yet."""
        feed = web._MovementsFeed()
        request = _Request(_MOVEMENTS_CALL)
        feed.on_request(request)

        feed.on_response(SimpleNamespace(request=request, status=200))

        assert feed.state(0) is None

    @pytest.mark.parametrize(
        ("path", "status"),
        [
            pytest.param(_CARD_CALL, 500, id="card-call-500"),
            pytest.param(_MOVEMENTS_CALL, 500, id="movements-call-500"),
            pytest.param(_MOVEMENTS_CALL, 403, id="movements-call-403"),
        ],
    )
    def test_error_status_fails_the_load(self, path, status):
        """Any call of the chain answering an error status fails the load."""
        feed = web._MovementsFeed()

        _answer(feed, path, status)

        assert feed.state(0) == web._LOAD_FAILED

    def test_network_failure_fails_the_load(self):
        """A call that never got a response fails the load."""
        feed = web._MovementsFeed()
        request = _Request(_MOVEMENTS_CALL)
        feed.on_request(request)

        feed.on_request_failed(request)

        assert feed.state(0) == web._LOAD_FAILED

    def test_body_failure_after_a_2xx_status_fails_the_load(self):
        """A call whose body dies after a 2xx status line is a failure, not a finished load."""
        feed = web._MovementsFeed()
        request = _Request(_MOVEMENTS_CALL)
        feed.on_request(request)
        feed.on_response(SimpleNamespace(request=request, status=200))

        feed.on_request_failed(request)

        assert feed.state(0) == web._LOAD_FAILED

    def test_mark_skips_earlier_loads(self):
        """Only calls started after the mark count."""
        feed = web._MovementsFeed()
        _answer(feed, _MOVEMENTS_CALL)

        since = feed.mark()

        assert feed.state(since) is None

    def test_call_left_hanging_before_the_mark_is_ignored(self):
        """A call an earlier load never finished neither blocks nor decides the next one."""
        feed = web._MovementsFeed()
        hung = _Request(_MOVEMENTS_CALL)
        feed.on_request(hung)
        since = feed.mark()

        _answer(feed, _MOVEMENTS_CALL)
        feed.on_request_failed(hung)

        assert feed.state(since) == web._LOAD_DONE

    def test_redirect_is_a_step_not_a_failure(self):
        """A 3xx hop leaves the load under way until the redirected call answers."""
        feed = web._MovementsFeed()

        _answer(feed, _MOVEMENTS_CALL, 302)

        assert feed.state(0) is None

    @pytest.mark.parametrize(
        ("path", "method"),
        [
            pytest.param(
                "/credit-card-banking-statement/billing-date/list", "POST", id="other-bff"
            ),
            pytest.param(_MOVEMENTS_CALL, "OPTIONS", id="cors-preflight"),
        ],
    )
    def test_calls_that_are_not_a_load_step_are_ignored(self, path, method):
        """Calls outside /movement-cc/ and CORS preflights neither block nor decide a load."""
        feed = web._MovementsFeed()

        _answer(feed, path, 500 if method == "POST" else 204, method)

        assert feed.state(0) is None


class _CardLocator:
    def __init__(self, page, selector, matches):
        self.page = page
        self.selector = selector
        self.matches = matches

    @property
    def first(self):
        return self

    def count(self):
        return self.matches

    def wait_for(self, **kwargs):
        pass

    def click(self, **kwargs):
        self.page.clicked.append(self.selector)


class _DashboardPage(_SurfacePage):
    """A dashboard whose credit-cards grid may or may not hold the product card."""

    def __init__(self, grid_matches):
        super().__init__([_NO_TABLE])
        self.grid_matches = grid_matches
        self.clicked = []

    def locator(self, selector):
        matches = self.grid_matches if "grid-credit-cards" in selector else 1
        return _CardLocator(self, selector, matches)

    def evaluate(self, script, *args):
        if script is web._CARD_DETAIL_READY_JS:
            return True
        return super().evaluate(script, *args)


class TestOpenCardDetail:
    @pytest.mark.parametrize(
        ("grid_matches", "expected"),
        [
            pytest.param(1, "div.grid-container.grid-credit-cards a.div-product", id="grid-card"),
            pytest.param(0, "a.div-product", id="markup-drift-fallback"),
        ],
    )
    def test_opens_the_credit_card_from_the_grid(self, grid_matches, expected):
        """The card inside the credit-cards grid is clicked, else any product card."""
        page = _DashboardPage(grid_matches)

        assert web._open_card_detail(page) is True
        assert page.clicked == [expected]


class TestDismissOverlays:
    def test_bounded_and_answers_the_idle_modal_first(self):
        """The idle modal is checked first, then at most three backdrop clicks."""
        page = _SurfacePage([_NO_TABLE], backdrop=True)

        web._dismiss_overlays(page)

        assert page.scripts[0] is web._IDLE_MODAL_JS
        assert page.scripts.count(web._DISMISS_OVERLAY_JS) == 3
