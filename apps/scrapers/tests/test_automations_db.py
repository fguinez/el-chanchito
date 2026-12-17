"""Automations (V052) against a real PostgreSQL: definition validation, every
condition kind, match modes, per-action ranking, only-empty semantics,
provenance, the insert trigger, recompute scopes, previews, and the migration
of category_rules / description_aliases rows.

Skipped unless TEST_DATABASE_URL is set (see conftest.py). Every description,
product and figure is synthetic (see the repo's personal-data policy).
"""

from datetime import UTC, date, datetime
from uuid import UUID, uuid4

import psycopg
import pytest
from psycopg.rows import DictRow, dict_row
from psycopg.types.json import Jsonb

from db import writer
from product_model import ScrapedTransaction, TransactionLocation
from tests.conftest import MIGRATIONS_DIR, apply_migrations

SEEDED_USER_ID = UUID("00000000-0000-0000-0000-000000000001")
DAY = date(2026, 3, 10)


def _product(conn, *, institution="banchile", kind="checking", currency="CLP"):
    """A fresh product under its own account, so identities never collide."""
    suffix = uuid4().hex[:8]
    account_id = conn.execute(
        "INSERT INTO accounts (user_id, institution_id, name) "
        "SELECT %s, id, %s FROM institutions WHERE slug = %s RETURNING id",
        (SEEDED_USER_ID, f"Sintetica {suffix}", institution),
    ).fetchone()["id"]
    return conn.execute(
        "INSERT INTO products (account_id, name, slug, kind, currency) "
        "VALUES (%s, %s, %s, %s, %s) RETURNING id",
        (account_id, f"Producto {suffix}", f"producto-{suffix}", kind, currency),
    ).fetchone()["id"]


def _category(conn, name):
    return conn.execute(
        "INSERT INTO categories (name) VALUES (%s) RETURNING id", (name,)
    ).fetchone()["id"]


def _automation(
    conn,
    conditions,
    actions,
    *,
    priority=0,
    match_mode="all",
    enabled=True,
    created_at=None,
    automation_id=None,
    name="Sintetica",
):
    return conn.execute(
        """
        INSERT INTO automations
            (id, name, enabled, priority, match_mode, conditions, actions, created_at)
        VALUES (COALESCE(%s, gen_random_uuid()), %s, %s, %s, %s, %s, %s,
                COALESCE(%s, now()))
        RETURNING id
        """,
        (
            automation_id,
            name,
            enabled,
            priority,
            match_mode,
            Jsonb(conditions),
            Jsonb(actions),
            created_at,
        ),
    ).fetchone()["id"]


def _txn(conn, product_id, description="COMPRA SINTETICA", amount=-999999, day=DAY, **extra):
    """Insert one transaction (the trigger runs) and return the stored row."""
    columns = {
        "product_id": product_id,
        "description": description,
        "amount": amount,
        "transaction_date": day,
        **extra,
    }
    names = ", ".join(columns)
    marks = ", ".join(["%s"] * len(columns))
    return conn.execute(
        f"INSERT INTO transactions ({names}) VALUES ({marks}) RETURNING *",
        list(columns.values()),
    ).fetchone()


def _row(conn, txn_id):
    return conn.execute("SELECT * FROM transactions WHERE id = %s", (txn_id,)).fetchone()


def _desc(op, value):
    return {"field": "description", "op": op, "value": value}


def _label(text):
    return {"set_description": text}


@pytest.fixture
def product(db_conn):
    return _product(db_conn)


def _relabelled(conn, product_id, condition, **txn):
    """The auto_description a single-condition automation gives a new row."""
    _automation(conn, [condition], _label("Coincide"))
    return _txn(conn, product_id, **txn)["auto_description"]


class TestDefinitionValidation:
    @pytest.mark.parametrize(
        ("match_mode", "conditions", "actions"),
        [
            ("all", [], _label("X")),
            ("all", [{"field": "color", "value": "rojo"}], _label("X")),
            ("both", [_desc("exact", "A")], _label("X")),
            ("all", [_desc("like", "A")], _label("X")),
            ("all", [_desc("exact", "   ")], _label("X")),
            ("all", [_desc("exact", "A")], {}),
            ("all", [_desc("exact", "A")], {"set_colour": "rojo"}),
            ("all", [_desc("exact", "A")], {"set_category": "not-a-uuid"}),
            ("all", [_desc("exact", "A")], {"mark_internal_transfer": False}),
            ("all", [_desc("exact", "A")], {"set_note": " "}),
            ("all", [{"field": "amount", "min": 1000000}], _label("X")),
            ("all", [{"field": "amount", "currency": "CLP"}], _label("X")),
            (
                "all",
                [{"field": "amount", "min": 2500000, "max": 1000000, "currency": "CLP"}],
                _label("X"),
            ),
            ("all", [{"field": "amount", "min": "1000000", "currency": "CLP"}], _label("X")),
            ("all", [{"field": "day_of_month", "from": 0, "to": 5}], _label("X")),
            ("all", [{"field": "day_of_month", "from": 10, "to": 5}], _label("X")),
            ("all", [{"field": "date_range", "from": "2026-02-30"}], _label("X")),
            (
                "all",
                [{"field": "date_range", "from": "2026-03-10", "to": "2026-03-01"}],
                _label("X"),
            ),
            ("all", [{"field": "weekday", "values": [8]}], _label("X")),
            ("all", [{"field": "merchant_category_code", "values": []}], _label("X")),
            ("all", [{"field": "merchant_category_code", "values": ["581"]}], _label("X")),
            ("all", [{"field": "merchant_category_code", "values": [5812]}], _label("X")),
            ("all", [{"field": "merchant_category_code", "values": ["58a2"]}], _label("X")),
            ("all", [{"field": "merchant_category_code", "values": ["group:"]}], _label("X")),
            (
                "all",
                [{"field": "merchant_category_code", "values": ["group:Restaurantes"]}],
                _label("X"),
            ),
            ("all", [{"field": "merchant_category_code", "values": ["grupo:otros"]}], _label("X")),
            (
                "all",
                [{"field": "merchant_category_code", "values": ["group:no-existe"]}],
                _label("X"),
            ),
            ("all", [{"field": "product", "values": []}], _label("X")),
            (
                "all",
                [{"field": "location", "subfield": "street", "op": "exact", "value": "A"}],
                _label("X"),
            ),
            ("all", [{"field": "category", "op": "in", "values": []}], _label("X")),
            ("all", [{"field": "direction", "value": "both"}], _label("X")),
            ("all", [_desc("exact", "A")], {"set_location": {}}),
            ("all", [_desc("exact", "A")], {"set_location": {"street": "Calle"}}),
            ("all", [_desc("exact", "A")], {"set_location": {"city": " "}}),
            ("all", [_desc("exact", "A")], {"set_location": {"city": None}}),
            ("all", [_desc("exact", "A")], {"set_location": "Ciudad Ficticia"}),
            ("all", [_desc("exact", "A")], {"set_merchant_category": 5812}),
            ("all", [_desc("exact", "A")], {"set_merchant_category": "581"}),
            ("all", [_desc("exact", "A")], {"set_merchant_category": ["5812"]}),
        ],
    )
    def test_a_malformed_definition_is_rejected(self, db_conn, match_mode, conditions, actions):
        with pytest.raises(psycopg.errors.CheckViolation):
            _automation(db_conn, conditions, actions, match_mode=match_mode)

    def test_every_condition_kind_and_action_is_accepted(self, db_conn):
        category = _category(db_conn, "Sintetica")

        _automation(
            db_conn,
            [
                _desc("starts_with", "COMPRA"),
                {"field": "amount", "min": -2500000, "max": None, "currency": "CLP", "abs": True},
                {"field": "direction", "value": "expense"},
                {"field": "currency", "values": ["CLP"]},
                {"field": "product", "values": [str(uuid4())]},
                {"field": "institution", "values": ["banchile"]},
                {"field": "product_kind", "values": ["credit_card"]},
                {"field": "date_range", "from": "2026-01-01", "to": None},
                {"field": "day_of_month", "from": 1, "to": 5},
                {"field": "weekday", "values": [1, 7]},
                {"field": "location", "subfield": "city", "op": "contains", "value": "Ciudad"},
                {"field": "merchant_category_code", "values": ["5812", "0742"]},
                {"field": "merchant_category_code", "values": ["group:juegos-de-azar", "5999"]},
                {"field": "category", "op": "is_empty"},
                {"field": "category", "op": "in", "values": [str(category)]},
            ],
            {
                "set_category": str(category),
                "set_description": "Etiqueta",
                "set_note": "Nota",
                "mark_internal_transfer": True,
                "set_merchant_category": "5812",
            },
        )


class TestDescriptionCondition:
    def test_exact_is_trimmed_and_case_insensitive(self, db_conn, product):
        _automation(db_conn, [_desc("exact", " Compra Web ")], _label("Coincide"))

        assert _txn(db_conn, product, "  COMPRA WEB  ")["auto_description"] == "Coincide"
        assert _txn(db_conn, product, "COMPRA WEB 1234")["auto_description"] is None

    def test_contains_is_a_literal_substring(self, db_conn, product):
        _automation(db_conn, [_desc("contains", "50%_off")], _label("Coincide"))

        assert _txn(db_conn, product, "PROMO 50%_OFF HOY")["auto_description"] == "Coincide"
        assert _txn(db_conn, product, "PROMO 50XYOFF")["auto_description"] is None

    def test_starts_with_ignores_leading_spaces_and_case(self, db_conn, product):
        _automation(db_conn, [_desc("starts_with", "uber")], _label("Coincide"))

        assert _txn(db_conn, product, "  UBER *TRIP")["auto_description"] == "Coincide"
        assert _txn(db_conn, product, "PAGO UBER")["auto_description"] is None

    def test_not_contains_matches_when_absent(self, db_conn, product):
        _automation(db_conn, [_desc("not_contains", "uber")], _label("Coincide"))

        assert _txn(db_conn, product, "COMPRA WEB")["auto_description"] == "Coincide"
        assert _txn(db_conn, product, "UBER *TRIP")["auto_description"] is None

    def test_matches_the_raw_description_not_the_display_text(self, db_conn, product):
        _automation(db_conn, [_desc("exact", "Personalizada")], _label("Coincide"))

        row = _txn(db_conn, product, "COMPRA WEB", custom_description="Personalizada")

        assert row["auto_description"] is None

    @pytest.mark.parametrize("blank", [None, "", "   "])
    def test_a_blank_needle_never_matches(self, db_conn, blank):
        matched = db_conn.execute(
            "SELECT automation_text_matches('COMPRA WEB', 'contains', %s) AS m", (blank,)
        ).fetchone()["m"]

        assert matched is False


class TestAmountCondition:
    def _bounded(self, **bounds):
        return {"field": "amount", "currency": "CLP", **bounds}

    def test_bounds_are_inclusive_on_the_signed_amount(self, db_conn, product):
        _automation(db_conn, [self._bounded(min=-2500000, max=-1000000)], _label("Rango"))

        assert _txn(db_conn, product, amount=-2500000)["auto_description"] == "Rango"
        assert _txn(db_conn, product, amount=-1000000)["auto_description"] == "Rango"
        assert _txn(db_conn, product, amount=-999999)["auto_description"] is None
        assert _txn(db_conn, product, amount=2000000)["auto_description"] is None

    def test_open_ends(self, db_conn, product):
        _automation(db_conn, [self._bounded(min=1000000)], _label("Desde"))

        assert _txn(db_conn, product, amount=999999)["auto_description"] is None
        assert _txn(db_conn, product, amount=2500000)["auto_description"] == "Desde"

    def test_abs_compares_the_absolute_value(self, db_conn, product):
        _automation(db_conn, [self._bounded(min=1000000, max=2500000, abs=True)], _label("Abs"))

        assert _txn(db_conn, product, amount=-2000000)["auto_description"] == "Abs"
        assert _txn(db_conn, product, amount=2000000)["auto_description"] == "Abs"
        assert _txn(db_conn, product, amount=-999999)["auto_description"] is None

    def test_bounds_only_apply_to_their_currency(self, db_conn):
        usd = _product(db_conn, currency="USD")
        _automation(db_conn, [self._bounded(min=1000, max=2000)], _label("SoloCLP"))

        assert _txn(db_conn, usd, amount=1234.56)["auto_description"] is None


class TestScopeConditions:
    def test_direction(self, db_conn, product):
        _automation(db_conn, [{"field": "direction", "value": "income"}], _label("Ingreso"))

        assert _txn(db_conn, product, amount=1000000)["auto_description"] == "Ingreso"
        assert _txn(db_conn, product, amount=-1000000)["auto_description"] is None

    def test_currency(self, db_conn, product):
        usd = _product(db_conn, currency="USD")
        _automation(db_conn, [{"field": "currency", "values": ["usd"]}], _label("Dolares"))

        assert _txn(db_conn, usd)["auto_description"] == "Dolares"
        assert _txn(db_conn, product)["auto_description"] is None

    def test_product(self, db_conn, product):
        other = _product(db_conn)
        _automation(db_conn, [{"field": "product", "values": [str(product).upper()]}], _label("P"))

        assert _txn(db_conn, product)["auto_description"] == "P"
        assert _txn(db_conn, other)["auto_description"] is None

    def test_institution(self, db_conn, product):
        other = _product(db_conn, institution="santander")
        _automation(db_conn, [{"field": "institution", "values": ["santander"]}], _label("I"))

        assert _txn(db_conn, other)["auto_description"] == "I"
        assert _txn(db_conn, product)["auto_description"] is None

    def test_product_kind(self, db_conn, product):
        card = _product(db_conn, kind="credit_card")
        _automation(db_conn, [{"field": "product_kind", "values": ["credit_card"]}], _label("K"))

        assert _txn(db_conn, card)["auto_description"] == "K"
        assert _txn(db_conn, product)["auto_description"] is None


class TestDateConditions:
    def test_date_range_is_inclusive(self, db_conn, product):
        condition = {"field": "date_range", "from": "2026-03-01", "to": "2026-03-31"}
        _automation(db_conn, [condition], _label("Marzo"))

        assert _txn(db_conn, product, day=date(2026, 3, 1))["auto_description"] == "Marzo"
        assert _txn(db_conn, product, day=date(2026, 3, 31))["auto_description"] == "Marzo"
        assert _txn(db_conn, product, day=date(2026, 4, 1))["auto_description"] is None

    def test_day_of_month(self, db_conn, product):
        _automation(db_conn, [{"field": "day_of_month", "from": 1, "to": 5}], _label("Inicio"))

        assert _txn(db_conn, product, day=date(2026, 3, 5))["auto_description"] == "Inicio"
        assert _txn(db_conn, product, day=date(2026, 3, 6))["auto_description"] is None

    def test_weekday_is_iso(self, db_conn, product):
        saturday = date(2026, 3, 7)
        assert saturday.isoweekday() == 6
        _automation(db_conn, [{"field": "weekday", "values": [6, 7]}], _label("Finde"))

        assert _txn(db_conn, product, day=saturday)["auto_description"] == "Finde"
        assert _txn(db_conn, product, day=date(2026, 3, 9))["auto_description"] is None

    def test_whole_number_floats_are_accepted_and_match(self, db_conn, product):
        """JSON may carry 5.0; it must never make the insert trigger fail."""
        saturday = date(2026, 3, 7)
        _automation(
            db_conn,
            [
                {"field": "day_of_month", "from": 1.0, "to": 7.0},
                {"field": "weekday", "values": [6.0]},
            ],
            _label("Flotante"),
        )

        assert _txn(db_conn, product, day=saturday)["auto_description"] == "Flotante"
        assert _txn(db_conn, product, day=date(2026, 3, 8))["auto_description"] is None


class TestLocationAndCategoryConditions:
    def test_location_subfields(self, db_conn, product):
        condition = {"field": "location", "subfield": "country", "op": "exact", "value": "peru"}
        _automation(db_conn, [condition], _label("Viaje"))

        assert _txn(db_conn, product, location_country="Peru")["auto_description"] == "Viaje"
        assert _txn(db_conn, product, location_country="Chile")["auto_description"] is None
        assert _txn(db_conn, product)["auto_description"] is None

    def test_location_contains(self, db_conn, product):
        condition = {"field": "location", "subfield": "name", "op": "contains", "value": "mall"}
        _automation(db_conn, [condition], _label("Mall"))

        assert _txn(db_conn, product, location_name="Mall Sintetico")["auto_description"] == "Mall"

    def test_category_is_empty_and_in(self, db_conn, product):
        category = _category(db_conn, "Sintetica")
        _automation(db_conn, [{"field": "category", "op": "is_empty"}], {"set_note": "Vacia"})
        _automation(
            db_conn,
            [{"field": "category", "op": "in", "values": [str(category)]}],
            _label("En categoria"),
        )

        empty = _txn(db_conn, product)
        categorized = _txn(db_conn, product, category_id=category)

        assert (empty["notes"], empty["auto_description"]) == ("Vacia", None)
        assert (categorized["notes"], categorized["auto_description"]) == (None, "En categoria")


class TestMerchantCategoryCondition:
    """V055, V059: the row's MCC or its rubro group is listed; no code, no match."""

    def test_matches_a_listed_code_only(self, db_conn, product):
        condition = {"field": "merchant_category_code", "values": ["5812", "5814"]}
        _automation(db_conn, [condition], _label("Comida"))

        assert _txn(db_conn, product, merchant_category_code="5814")["auto_description"] == (
            "Comida"
        )
        assert _txn(db_conn, product, merchant_category_code="5411")["auto_description"] is None
        assert _txn(db_conn, product)["auto_description"] is None

    def test_a_code_filled_later_is_recomputed(self, db_conn, product):
        """A pending row gains its code when it settles under the same key."""
        _automation(
            db_conn, [{"field": "merchant_category_code", "values": ["5812"]}], _label("Comida")
        )
        row = _txn(db_conn, product)

        db_conn.execute(
            "UPDATE transactions SET merchant_category_code = '5812' WHERE id = %s", (row["id"],)
        )
        db_conn.execute("SELECT recompute_automations(ARRAY[%s]::uuid[])", (row["id"],))

        assert _row(db_conn, row["id"])["auto_description"] == "Comida"

    def test_a_group_matches_its_codes_and_range_defaults(self, db_conn, product):
        _automation(
            db_conn,
            [{"field": "merchant_category_code", "values": ["group:viajes", "5999"]}],
            _label("Viaje"),
        )

        for code in ("7011", "3005", "5999"):
            assert _txn(db_conn, product, merchant_category_code=code)["auto_description"] == (
                "Viaje"
            )
        assert _txn(db_conn, product, merchant_category_code="5411")["auto_description"] is None
        assert _txn(db_conn, product)["auto_description"] is None

    def test_otros_covers_unlisted_codes(self, db_conn, product):
        _automation(
            db_conn, [{"field": "merchant_category_code", "values": ["group:otros"]}], _label("O")
        )

        assert _txn(db_conn, product, merchant_category_code="0001")["auto_description"] == "O"

    def test_an_edit_to_an_unknown_group_is_rejected(self, db_conn):
        automation_id = _automation(
            db_conn, [{"field": "merchant_category_code", "values": ["5812"]}], _label("X")
        )

        with pytest.raises(psycopg.errors.CheckViolation, match="group:no-existe"):
            db_conn.execute(
                "UPDATE automations SET conditions = %s WHERE id = %s",
                (
                    Jsonb([{"field": "merchant_category_code", "values": ["group:no-existe"]}]),
                    automation_id,
                ),
            )


class TestMatchMode:
    def test_all_needs_every_condition(self, db_conn, product):
        _automation(
            db_conn,
            [_desc("contains", "compra"), {"field": "direction", "value": "income"}],
            _label("Ambas"),
        )

        assert _txn(db_conn, product, amount=-999999)["auto_description"] is None
        assert _txn(db_conn, product, amount=999999)["auto_description"] == "Ambas"

    def test_any_needs_one_condition(self, db_conn, product):
        _automation(
            db_conn,
            [_desc("contains", "uber"), {"field": "direction", "value": "income"}],
            _label("Alguna"),
            match_mode="any",
        )

        assert _txn(db_conn, product, "UBER *TRIP", amount=-999999)["auto_description"] == "Alguna"
        assert _txn(db_conn, product, "COMPRA", amount=999999)["auto_description"] == "Alguna"
        assert _txn(db_conn, product, "COMPRA", amount=-999999)["auto_description"] is None

    def test_disabled_never_matches(self, db_conn, product):
        _automation(db_conn, [_desc("contains", "compra")], _label("Apagada"), enabled=False)

        assert _txn(db_conn, product)["auto_description"] is None


class TestRanking:
    def test_each_field_goes_to_its_best_automation(self, db_conn, product):
        food = _category(db_conn, "Comida")
        other = _category(db_conn, "Otra")
        high = _automation(
            db_conn, [_desc("contains", "compra")], {"set_category": str(food)}, priority=10
        )
        low = _automation(
            db_conn,
            [_desc("contains", "compra")],
            {"set_category": str(other), "set_description": "Baja", "set_note": "Nota baja"},
        )

        row = _txn(db_conn, product)

        assert (row["category_id"], row["category_automation_id"]) == (food, high)
        assert (row["auto_description"], row["description_automation_id"]) == ("Baja", low)
        assert (row["notes"], row["notes_automation_id"]) == ("Nota baja", low)

    def test_ties_break_on_older_then_lower_id(self, db_conn, product):
        same = datetime(2026, 3, 1, tzinfo=UTC)
        _automation(
            db_conn,
            [_desc("contains", "compra")],
            _label("Nueva"),
            created_at=datetime(2026, 4, 1, tzinfo=UTC),
        )
        _automation(
            db_conn,
            [_desc("contains", "compra")],
            _label("AltaId"),
            created_at=same,
            automation_id=UUID("00000000-0000-4000-8000-0000000000ff"),
        )
        _automation(
            db_conn,
            [_desc("contains", "compra")],
            _label("BajaId"),
            created_at=same,
            automation_id=UUID("00000000-0000-4000-8000-000000000001"),
        )

        assert _txn(db_conn, product)["auto_description"] == "BajaId"

    def test_a_deleted_category_falls_through_to_the_next(self, db_conn, product):
        kept = _category(db_conn, "Vigente")
        _automation(
            db_conn, [_desc("contains", "compra")], {"set_category": str(uuid4())}, priority=10
        )
        fallback = _automation(db_conn, [_desc("contains", "compra")], {"set_category": str(kept)})

        row = _txn(db_conn, product)

        assert (row["category_id"], row["category_automation_id"]) == (kept, fallback)


class TestOnlyEmpty:
    def test_filled_or_manual_fields_are_left_alone(self, db_conn, product):
        mine = _category(db_conn, "Mia")
        theirs = _category(db_conn, "Automatica")
        _automation(
            db_conn,
            [_desc("contains", "compra")],
            {"set_category": str(theirs), "set_note": "Auto", "mark_internal_transfer": True},
        )

        preset = _txn(
            db_conn, product, category_id=mine, notes="Mi nota", is_internal_transfer=True
        )
        manual = _txn(db_conn, product, is_manually_categorized=True)
        blank_note = _txn(db_conn, product, notes="   ")

        assert preset["category_id"] == mine
        assert preset["category_automation_id"] is None
        assert preset["notes"] == "Mi nota"
        assert preset["notes_automation_id"] is None
        assert preset["internal_transfer_automation_id"] is None
        assert manual["category_id"] is None
        assert manual["category_automation_id"] is None
        assert blank_note["notes"] == "Auto"

    def test_the_trigger_skips_a_soft_deleted_insert(self, db_conn, product):
        _automation(db_conn, [_desc("contains", "compra")], _label("Auto"))

        row = _txn(db_conn, product, deleted_at=datetime(2026, 3, 11, tzinfo=UTC))

        assert row["auto_description"] is None


class TestDisplayDescription:
    def test_custom_then_auto_then_raw(self, db_conn, product):
        _automation(db_conn, [_desc("exact", "COMPRA WEB")], _label("Auto"))
        custom = _txn(db_conn, product, "COMPRA WEB", custom_description="Mia")
        auto = _txn(db_conn, product, "COMPRA WEB")
        raw = _txn(db_conn, product, "COMPRA SINTETICA")

        shown = {
            row["id"]: row["display"]
            for row in db_conn.execute(
                "SELECT id, COALESCE(custom_description, auto_description, description) "
                "AS display FROM transactions"
            )
        }

        assert shown == {custom["id"]: "Mia", auto["id"]: "Auto", raw["id"]: "COMPRA SINTETICA"}


def _recompute(conn, scope=None):
    return conn.execute("SELECT recompute_automations(%s::uuid[]) AS n", (scope,)).fetchone()["n"]


def _scope(conn, automation_id):
    return conn.execute("SELECT automation_scope(%s) AS ids", (automation_id,)).fetchone()["ids"]


class TestRecompute:
    def test_all_fills_existing_rows_once(self, db_conn, product):
        old = _txn(db_conn, product)
        _automation(db_conn, [_desc("contains", "compra")], _label("Auto"))

        assert _recompute(db_conn) == 1
        assert _row(db_conn, old["id"])["auto_description"] == "Auto"
        assert _recompute(db_conn) == 0

    def test_edit_recomputes_owned_and_newly_matching_rows(self, db_conn, product):
        before = _category(db_conn, "Antes")
        after = _category(db_conn, "Despues")
        rule = _automation(db_conn, [_desc("contains", "compra")], {"set_category": str(before)})
        owned = _txn(db_conn, product, "COMPRA WEB")
        hand = _txn(
            db_conn, product, "COMPRA SINTETICA", category_id=before, is_manually_categorized=True
        )
        newcomer = _txn(db_conn, product, "PAGO WEB")

        db_conn.execute(
            "UPDATE automations SET conditions = %s, actions = %s WHERE id = %s",
            (Jsonb([_desc("contains", "web")]), Jsonb({"set_category": str(after)}), rule),
        )
        changed = _recompute(db_conn, _scope(db_conn, rule))

        assert changed == 2
        assert _row(db_conn, owned["id"])["category_id"] == after
        assert _row(db_conn, newcomer["id"])["category_id"] == after
        assert _row(db_conn, newcomer["id"])["category_automation_id"] == rule
        assert _row(db_conn, hand["id"])["category_id"] == before

    def test_delete_hands_fields_to_the_next_automation_or_clears_them(self, db_conn, product):
        first = _category(db_conn, "Primera")
        second = _category(db_conn, "Segunda")
        top = _automation(
            db_conn,
            [_desc("contains", "compra")],
            {"set_category": str(first), "set_note": "Nota", "mark_internal_transfer": True},
            priority=10,
        )
        backup = _automation(db_conn, [_desc("contains", "compra")], {"set_category": str(second)})
        row = _txn(db_conn, product)
        assert row["is_internal_transfer"] is True

        scope = _scope(db_conn, top)
        db_conn.execute("DELETE FROM automations WHERE id = %s", (top,))
        _recompute(db_conn, scope)
        after = _row(db_conn, row["id"])

        assert (after["category_id"], after["category_automation_id"]) == (second, backup)
        assert (after["notes"], after["notes_automation_id"]) == (None, None)
        assert after["is_internal_transfer"] is False
        assert after["internal_transfer_automation_id"] is None

    def test_fields_without_provenance_are_never_reset(self, db_conn, product):
        mine = _category(db_conn, "Mia")
        row = _txn(
            db_conn,
            product,
            category_id=mine,
            notes="Mi nota",
            is_internal_transfer=True,
            custom_description="Mia",
        )

        _recompute(db_conn)
        after = _row(db_conn, row["id"])

        assert (after["category_id"], after["notes"]) == (mine, "Mi nota")
        assert after["is_internal_transfer"] is True
        assert after["custom_description"] == "Mia"

    def test_soft_deleted_rows_are_skipped(self, db_conn, product):
        row = _txn(db_conn, product)
        db_conn.execute("UPDATE transactions SET deleted_at = now() WHERE id = %s", (row["id"],))
        rule = _automation(db_conn, [_desc("contains", "compra")], _label("Auto"))

        assert _recompute(db_conn) == 0
        assert _scope(db_conn, rule) == []
        assert _row(db_conn, row["id"])["auto_description"] is None

    def test_a_scope_leaves_other_rows_alone(self, db_conn, product):
        inside = _txn(db_conn, product)
        outside = _txn(db_conn, product)
        _automation(db_conn, [_desc("contains", "compra")], _label("Auto"))

        assert _recompute(db_conn, [inside["id"]]) == 1
        assert _row(db_conn, outside["id"])["auto_description"] is None

    def test_a_scrape_that_fills_a_stored_row_reapplies_automations(self, db_conn, product):
        condition = {"field": "location", "subfield": "country", "op": "exact", "value": "peru"}
        _automation(db_conn, [condition], _label("Viaje"))
        stored = _txn(db_conn, product)
        assert stored["auto_description"] is None

        scraped = ScrapedTransaction(
            institution="banchile",
            product_kind="checking",
            description=stored["description"],
            amount=stored["amount"],
            transaction_date=DAY,
            external_id="SINTETICO-0001",
            location=TransactionLocation(country="Peru"),
        )
        writer._fill_stored_row(db_conn, stored["id"], scraped)

        row = _row(db_conn, stored["id"])
        assert row["location_country"] == "Peru"
        assert row["auto_description"] == "Viaje"


class TestManualEditTracking:
    def _owned(self, conn, product):
        category = _category(conn, "Automatica")
        rule = _automation(
            conn,
            [_desc("contains", "compra")],
            {
                "set_category": str(category),
                "set_description": "Auto",
                "set_note": "Nota auto",
                "mark_internal_transfer": True,
            },
        )
        return rule, _txn(conn, product)

    def test_a_manual_write_drops_provenance_and_survives_recompute(self, db_conn, product):
        _, row = self._owned(db_conn, product)
        mine = _category(db_conn, "Mia")

        db_conn.execute(
            "UPDATE transactions SET category_id = %s, is_manually_categorized = true, "
            "notes = NULL, is_internal_transfer = false WHERE id = %s",
            (mine, row["id"]),
        )
        _recompute(db_conn)
        after = _row(db_conn, row["id"])

        assert (after["category_id"], after["category_automation_id"]) == (mine, None)
        assert (after["notes"], after["notes_automation_id"]) == (None, None)
        assert after["notes_is_manual"] is True
        assert after["is_internal_transfer"] is False
        assert after["internal_transfer_automation_id"] is None
        assert after["internal_transfer_is_manual"] is True
        assert after["description_automation_id"] is not None

    def test_other_columns_keep_provenance(self, db_conn, product):
        rule, row = self._owned(db_conn, product)

        db_conn.execute(
            "UPDATE transactions SET location_city = 'Ciudad Ficticia', "
            "billing_status = 'unbilled', updated_at = now() WHERE id = %s",
            (row["id"],),
        )
        after = _row(db_conn, row["id"])

        assert after["category_automation_id"] == rule
        assert after["notes_automation_id"] == rule
        assert after["internal_transfer_automation_id"] == rule
        assert (after["notes_is_manual"], after["internal_transfer_is_manual"]) == (False, False)

    def test_recompute_writes_are_not_manual(self, db_conn, product):
        rule, row = self._owned(db_conn, product)
        scope = _scope(db_conn, rule)
        db_conn.execute("DELETE FROM automations WHERE id = %s", (rule,))

        _recompute(db_conn, scope)
        after = _row(db_conn, row["id"])

        assert (after["notes_is_manual"], after["internal_transfer_is_manual"]) == (False, False)
        assert db_conn.execute(
            "SELECT current_setting('el_chanchito.applying_automations', true) AS v"
        ).fetchone()["v"] in (None, "", "off")

    def test_a_category_flagged_manual_is_kept_by_recompute(self, db_conn, product):
        rule, row = self._owned(db_conn, product)
        db_conn.execute(
            "UPDATE transactions SET is_manually_categorized = true WHERE id = %s", (row["id"],)
        )
        scope = _scope(db_conn, rule)
        db_conn.execute("DELETE FROM automations WHERE id = %s", (rule,))

        _recompute(db_conn, scope)
        after = _row(db_conn, row["id"])

        assert after["category_id"] == row["category_id"]
        assert after["category_automation_id"] is None

    def test_manual_flags_stop_automations_filling(self, db_conn, product):
        _automation(
            db_conn,
            [_desc("contains", "compra")],
            {"set_note": "Auto", "mark_internal_transfer": True},
        )

        row = _txn(db_conn, product, notes_is_manual=True, internal_transfer_is_manual=True)

        assert (row["notes"], row["is_internal_transfer"]) == (None, False)


class TestSetLocation:
    PLACE = {"name": "Tienda Ficticia", "city": "Ciudad Ficticia", "country": "XX"}

    def _location(self, row):
        return (row["location_name"], row["location_city"], row["location_country"])

    def test_fills_a_row_with_no_location(self, db_conn, product):
        rule = _automation(db_conn, [_desc("contains", "compra")], {"set_location": self.PLACE})

        row = _txn(db_conn, product)

        assert self._location(row) == ("Tienda Ficticia", "Ciudad Ficticia", "XX")
        assert row["location_automation_id"] == rule

    def test_a_partial_key_set_leaves_the_rest_null(self, db_conn, product):
        _automation(db_conn, [_desc("contains", "compra")], {"set_location": {"country": "XX"}})

        assert self._location(_txn(db_conn, product)) == (None, None, "XX")

    @pytest.mark.parametrize(
        "present",
        [
            {"location_city": "Otra Ciudad"},
            {"location_latitude": -33.0, "location_longitude": -70.0},
            {"location_is_manual": True},
        ],
    )
    def test_any_location_or_a_manual_one_blocks_it(self, db_conn, product, present):
        _automation(db_conn, [_desc("contains", "compra")], {"set_location": self.PLACE})

        row = _txn(db_conn, product, **present)

        assert row["location_name"] is None
        assert row["location_automation_id"] is None

    def test_the_location_is_one_field_for_ranking(self, db_conn, product):
        high = _automation(
            db_conn, [_desc("contains", "compra")], {"set_location": {"city": "Alta"}}, priority=10
        )
        _automation(db_conn, [_desc("contains", "compra")], {"set_location": self.PLACE})

        row = _txn(db_conn, product)

        assert self._location(row) == (None, "Alta", None)
        assert row["location_automation_id"] == high

    def test_delete_and_recompute_clears_it_unless_manual(self, db_conn, product):
        rule = _automation(db_conn, [_desc("contains", "compra")], {"set_location": self.PLACE})
        cleared = _txn(db_conn, product)
        kept = _txn(db_conn, product)
        db_conn.execute(
            "UPDATE transactions SET location_is_manual = true WHERE id = %s", (kept["id"],)
        )

        scope = _scope(db_conn, rule)
        db_conn.execute("DELETE FROM automations WHERE id = %s", (rule,))
        _recompute(db_conn, scope)

        assert self._location(_row(db_conn, cleared["id"])) == (None, None, None)
        after = _row(db_conn, kept["id"])
        assert self._location(after) == ("Tienda Ficticia", "Ciudad Ficticia", "XX")
        assert after["location_automation_id"] is None

    def test_a_manual_location_edit_drops_provenance(self, db_conn, product):
        _automation(db_conn, [_desc("contains", "compra")], {"set_location": self.PLACE})
        row = _txn(db_conn, product)

        db_conn.execute(
            "UPDATE transactions SET location_city = 'Mi Ciudad' WHERE id = %s", (row["id"],)
        )

        assert _row(db_conn, row["id"])["location_automation_id"] is None


class TestLinkedTransfer:
    def test_recompute_keeps_the_flag_of_a_linked_row(self, db_conn, product):
        rule = _automation(db_conn, [_desc("contains", "compra")], {"mark_internal_transfer": True})
        row = _txn(db_conn, product)
        db_conn.execute(
            """
            INSERT INTO internal_transfers
                (description, amount, from_product_id, transfer_date, to_transaction_id)
            VALUES ('Traspaso sintetico', 1000000, %s, %s, %s)
            """,
            (product, DAY, row["id"]),
        )

        scope = _scope(db_conn, rule)
        db_conn.execute("DELETE FROM automations WHERE id = %s", (rule,))
        _recompute(db_conn, scope)
        after = _row(db_conn, row["id"])

        assert after["is_internal_transfer"] is True
        assert after["internal_transfer_automation_id"] is None


def _outcomes(conn, txn_id, conditions, actions, priority, self_id):
    """automation_action_outcomes for one row, as a list of dicts."""
    return conn.execute(
        "SELECT automation_action_outcomes('all', %s, %s, %s, t, %s) AS o "
        "FROM transactions t WHERE id = %s",
        (Jsonb(conditions), Jsonb(actions), priority, self_id, txn_id),
    ).fetchone()["o"]


class TestBlockedActions:
    def _outcomes(self, conn, txn_id, actions, *, conditions=None, priority=0, self_id=None):
        conditions = conditions or [_desc("contains", "compra")]
        outcomes = _outcomes(conn, txn_id, conditions, actions, priority, self_id)
        assert sorted(o["action"] for o in outcomes) == sorted(actions)
        blocked = {
            o["action"]: {k: v for k, v in o.items() if k != "pending"}
            for o in outcomes
            if not o["pending"]
        }
        return blocked, [o["action"] for o in outcomes if o["pending"]]

    def test_no_match(self, db_conn, product):
        row = _txn(db_conn, product, "PAGO WEB")

        blocked, pending = self._outcomes(db_conn, row["id"], {"set_note": "Nota"})

        assert blocked == {"set_note": {"action": "set_note", "reason": "no_match"}}
        assert pending == []

    def test_outranked_names_the_winner(self, db_conn, product):
        winner = _automation(
            db_conn, [_desc("contains", "compra")], {"set_note": "Alta"}, priority=10, name="Gana"
        )
        row = _txn(db_conn, product)

        blocked, pending = self._outcomes(
            db_conn, row["id"], {"set_note": "Baja", "set_description": "Nueva"}
        )

        assert blocked["set_note"] == {
            "action": "set_note",
            "reason": "outranked",
            "automation_id": str(winner),
            "automation_name": "Gana",
            "automation_priority": 10,
        }
        assert pending == ["set_description"]

    def test_same_value(self, db_conn, product):
        rule = _automation(db_conn, [_desc("contains", "compra")], {"set_note": "Igual"})
        row = _txn(db_conn, product)

        blocked, _ = self._outcomes(db_conn, row["id"], {"set_note": "Igual"}, self_id=rule)

        assert blocked["set_note"]["reason"] == "same_value"

    def test_overridden_by_custom_description(self, db_conn, product):
        row = _txn(db_conn, product, custom_description="Mia")

        blocked, pending = self._outcomes(db_conn, row["id"], {"set_description": "Nueva"})

        assert blocked["set_description"]["reason"] == "overridden_by_custom_description"
        assert pending == []

    def test_manual(self, db_conn, product):
        category = _category(db_conn, "Sintetica")
        row = _txn(
            db_conn,
            product,
            is_manually_categorized=True,
            notes_is_manual=True,
            internal_transfer_is_manual=True,
            location_is_manual=True,
        )
        actions = {
            "set_category": str(category),
            "set_note": "Nota",
            "mark_internal_transfer": True,
            "set_location": {"city": "Ciudad Ficticia"},
        }

        blocked, pending = self._outcomes(db_conn, row["id"], actions)

        assert {key: b["reason"] for key, b in blocked.items()} == dict.fromkeys(actions, "manual")
        assert pending == []

    def test_not_empty(self, db_conn, product):
        legacy = _category(db_conn, "Legado")
        wanted = _category(db_conn, "Sintetica")
        row = _txn(
            db_conn,
            product,
            category_id=legacy,
            notes="Nota previa",
            is_internal_transfer=True,
            location_country="XX",
        )
        actions = {
            "set_category": str(wanted),
            "set_note": "Nota",
            "mark_internal_transfer": True,
            "set_location": {"city": "Ciudad Ficticia"},
        }

        blocked, _ = self._outcomes(db_conn, row["id"], actions)

        assert {key: b["reason"] for key, b in blocked.items()} == dict.fromkeys(
            actions, "not_empty"
        )

    def test_missing_category(self, db_conn, product):
        row = _txn(db_conn, product)

        blocked, _ = self._outcomes(db_conn, row["id"], {"set_category": str(uuid4())})

        assert blocked["set_category"]["reason"] == "missing_category"


class TestPendingActions:
    ACTIONS = {
        "set_category": None,
        "set_description": "Nueva",
        "set_note": "Nota",
        "mark_internal_transfer": True,
    }

    def _pending(self, conn, txn_id, actions, *, priority=0, self_id=None):
        outcomes = _outcomes(
            conn, txn_id, [_desc("contains", "compra")], actions, priority, self_id
        )
        return [o["action"] for o in outcomes if o["pending"]]

    def test_an_edit_replaces_its_saved_self(self, db_conn, product):
        category = _category(db_conn, "Sintetica")
        rule = _automation(db_conn, [_desc("contains", "compra")], _label("Vieja"))
        owned = _txn(db_conn, product)
        taken = _txn(
            db_conn,
            product,
            notes="Mia",
            is_internal_transfer=True,
            category_id=category,
            is_manually_categorized=True,
        )
        actions = {**self.ACTIONS, "set_category": str(category)}

        assert self._pending(db_conn, owned["id"], actions, self_id=rule) == [
            "set_category",
            "set_description",
            "set_note",
            "mark_internal_transfer",
        ]
        assert self._pending(db_conn, taken["id"], actions, self_id=rule) == ["set_description"]

    def test_a_field_counts_only_where_the_definition_would_win_it(self, db_conn, product):
        category = _category(db_conn, "Sintetica")
        _automation(db_conn, [_desc("contains", "compra")], _label("Vieja"))
        _automation(db_conn, [_desc("contains", "compra")], {"set_note": "Alta"}, priority=10)
        row = _txn(db_conn, product)
        actions = {**self.ACTIONS, "set_category": str(category)}

        same_rank = self._pending(db_conn, row["id"], actions)
        outranks_one = self._pending(db_conn, row["id"], actions, priority=5)
        outranks_all = self._pending(db_conn, row["id"], actions, priority=20)

        assert same_rank == ["set_category", "mark_internal_transfer"]
        assert outranks_one == ["set_category", "set_description", "mark_internal_transfer"]
        assert outranks_all == [
            "set_category",
            "set_description",
            "set_note",
            "mark_internal_transfer",
        ]

    def test_a_non_matching_definition_changes_nothing(self, db_conn, product):
        row = _txn(db_conn, product, "PAGO WEB")

        assert self._pending(db_conn, row["id"], {"set_note": "Nota"}) == []

    def test_definition_matches_an_unsaved_definition(self, db_conn, product):
        row = _txn(db_conn, product, "COMPRA WEB")

        matched = db_conn.execute(
            "SELECT automation_definition_matches('all', %s, t) AS m FROM transactions t "
            "WHERE id = %s",
            (Jsonb([_desc("exact", "compra web")]), row["id"]),
        ).fetchone()["m"]

        assert matched is True


class TestUserExamples:
    def test_description_country_and_dates_set_category_and_note(self, db_conn, product):
        travel = _category(db_conn, "Viajes")
        _automation(
            db_conn,
            [
                _desc("contains", "compra web"),
                {"field": "location", "subfield": "country", "op": "exact", "value": "Peru"},
                {"field": "date_range", "from": "2026-03-01", "to": "2026-03-15"},
            ],
            {"set_category": str(travel), "set_note": "Viaje sintetico"},
        )

        hit = _txn(db_conn, product, "COMPRA WEB 1234", location_country="Peru")
        wrong_country = _txn(db_conn, product, "COMPRA WEB 1234", location_country="Chile")
        late = _txn(
            db_conn, product, "COMPRA WEB 1234", location_country="Peru", day=date(2026, 3, 16)
        )

        assert (hit["category_id"], hit["notes"]) == (travel, "Viaje sintetico")
        assert (wrong_country["category_id"], wrong_country["notes"]) == (None, None)
        assert (late["category_id"], late["notes"]) == (None, None)

    def test_exact_amount_on_a_card_early_in_the_month_marks_a_transfer(self, db_conn):
        card = _product(db_conn, kind="credit_card")
        other = _product(db_conn, kind="credit_card")
        payments = _category(db_conn, "Pagos")
        _automation(
            db_conn,
            [
                {"field": "amount", "min": -1000000, "max": -1000000, "currency": "CLP"},
                {"field": "product", "values": [str(card)]},
                {"field": "day_of_month", "from": 1, "to": 5},
            ],
            {
                "set_category": str(payments),
                "set_description": "Pago tarjeta 1234",
                "mark_internal_transfer": True,
            },
        )

        hit = _txn(db_conn, card, amount=-1000000, day=date(2026, 3, 3))
        late = _txn(db_conn, card, amount=-1000000, day=date(2026, 3, 6))
        other_card = _txn(db_conn, other, amount=-1000000, day=date(2026, 3, 3))
        other_amount = _txn(db_conn, card, amount=-999999, day=date(2026, 3, 3))

        assert hit["category_id"] == payments
        assert hit["auto_description"] == "Pago tarjeta 1234"
        assert hit["is_internal_transfer"] is True
        for miss in (late, other_card, other_amount):
            assert (miss["category_id"], miss["auto_description"]) == (None, None)
            assert miss["is_internal_transfer"] is False

    def test_product_and_amount_range_relabel(self, db_conn, product):
        other = _product(db_conn)
        _automation(
            db_conn,
            [
                {"field": "product", "values": [str(product)]},
                {"field": "amount", "min": 999999, "max": 2500000, "currency": "CLP"},
            ],
            _label("Sueldo sintetico"),
        )

        assert _txn(db_conn, product, amount=999999)["auto_description"] == "Sueldo sintetico"
        assert _txn(db_conn, product, amount=2500000)["auto_description"] == "Sueldo sintetico"
        assert _txn(db_conn, product, amount=2500001)["auto_description"] is None
        assert _txn(db_conn, other, amount=1000000)["auto_description"] is None


class TestMigrationFromRulesAndAliases:
    """Stage V051-era rules, aliases and rows, apply V052, and check that no
    category and no displayed description changed."""

    PROBES = ["UBER *TRIP", "  uber eats  ", "SUPER SINTETICO", "SUPER", "COMPRA WEB", "OTRA"]

    def _stage(self, conn):
        product = _product(conn)
        usd = _product(conn, currency="USD")
        cats = {
            name: conn.execute(
                "INSERT INTO categories (name) VALUES (%s) RETURNING id", (name,)
            ).fetchone()["id"]
            for name in ("Transporte", "Comida", "Super", "Exacta")
        }
        # Contains rules (one with a higher priority than the exact rule) and
        # an exact rule that must still win; a blank rule is inert.
        conn.execute(
            "INSERT INTO category_rules (keyword, category_id, priority, match_type) VALUES "
            "('uber', %(t)s, 0, 'contains'), ('eats', %(c)s, 50, 'contains'), "
            "('super', %(s)s, 5, 'contains'), (' Super ', %(e)s, 0, 'exact'), "
            "('  ', %(t)s, 99, 'contains'), ('trip', %(c)s, 2147483647, 'contains'), "
            "('uber *trip', %(e)s, -2147483648, 'exact')",
            {"t": cats["Transporte"], "c": cats["Comida"], "s": cats["Super"], "e": cats["Exacta"]},
        )
        # An unconditional alias outranked by an amount-bound one with a lower
        # priority, plus a currency-only alias.
        conn.execute(
            "INSERT INTO description_aliases "
            "(match_description, match_type, alias, priority, amount_min, amount_max, currency) "
            "VALUES ('compra web', 'exact', 'General', 100, NULL, NULL, NULL), "
            "('compra', 'substring', 'Rango', 0, -2500000, -1000000, 'CLP'), "
            "('compra', 'substring', 'Dolares', 0, NULL, NULL, 'USD')"
        )
        rows = [
            (product, "UBER *TRIP", -999999, None, False),
            (product, "  uber eats  ", -999999, None, False),
            (product, "SUPER", -999999, None, False),
            (product, "SUPER SINTETICO", -999999, cats["Comida"], True),
            (product, "COMPRA WEB", -999999, None, False),
            (product, "COMPRA WEB", -2500000, None, False),
            (usd, "COMPRA WEB", -1234.56, None, False),
            (product, "OTRA", -999999, None, False),
        ]
        for product_id, description, amount, category, manual in rows:
            conn.execute(
                "INSERT INTO transactions (product_id, description, amount, transaction_date, "
                "category_id, is_manually_categorized) VALUES (%s, %s, %s, %s, %s, %s)",
                (product_id, description, amount, DAY, category, manual),
            )
        return product

    def _old_view(self, conn):
        rows = conn.execute(
            "SELECT t.id, t.category_id, COALESCE(t.custom_description, "
            "alias_for_transaction(t.description, t.amount, p.currency), t.description) AS shown "
            "FROM transactions t JOIN products p ON p.id = t.product_id"
        ).fetchall()
        probes = {
            probe: conn.execute("SELECT category_for_description(%s) AS c", (probe,)).fetchone()[
                "c"
            ]
            for probe in self.PROBES
        }
        return {row["id"]: (row["category_id"], row["shown"]) for row in rows}, probes

    def test_categories_and_display_are_unchanged(self, unmigrated_db):
        apply_migrations(unmigrated_db, before="V052")
        with psycopg.Connection[DictRow].connect(
            unmigrated_db, autocommit=True, row_factory=dict_row
        ) as conn:
            product = self._stage(conn)
            old_rows, old_probes = self._old_view(conn)

        apply_migrations(unmigrated_db)

        with psycopg.Connection[DictRow].connect(
            unmigrated_db, autocommit=True, row_factory=dict_row
        ) as conn:
            new_rows = {
                row["id"]: (row["category_id"], row["shown"])
                for row in conn.execute(
                    "SELECT id, category_id, COALESCE(custom_description, auto_description, "
                    "description) AS shown FROM transactions"
                )
            }
            new_probes = {probe: _txn(conn, product, probe)["category_id"] for probe in self.PROBES}
            presets = {row["preset"] for row in conn.execute("SELECT preset FROM automations")}
            count_row = conn.execute("SELECT count(*) AS n FROM automations").fetchone()
            leftovers = conn.execute(
                "SELECT to_regclass('category_rules') AS r, to_regclass('description_aliases') AS a, "
                "to_regproc('category_for_description') AS c, to_regproc('alias_for_transaction') AS f"
            ).fetchone()

        assert new_rows == old_rows
        assert new_probes == old_probes
        assert old_probes["  uber eats  "] is not None
        assert old_probes["UBER *TRIP"] is not None
        assert presets == {"category", "alias"}
        assert count_row is not None
        assert count_row["n"] == 9
        assert leftovers is not None
        assert set(leftovers.values()) == {None}

    def test_provenance_marks_rule_and_alias_values(self, unmigrated_db):
        apply_migrations(unmigrated_db, before="V052")
        with psycopg.Connection[DictRow].connect(
            unmigrated_db, autocommit=True, row_factory=dict_row
        ) as conn:
            self._stage(conn)

        apply_migrations(unmigrated_db)

        with psycopg.Connection[DictRow].connect(
            unmigrated_db, autocommit=True, row_factory=dict_row
        ) as conn:
            rows = {
                (row["description"], float(row["amount"])): row
                for row in conn.execute("SELECT * FROM transactions")
            }
            changed = _recompute(conn)

        assert rows[("UBER *TRIP", -999999.0)]["category_automation_id"] is not None
        assert rows[("SUPER SINTETICO", -999999.0)]["category_automation_id"] is None
        assert rows[("OTRA", -999999.0)]["description_automation_id"] is None
        assert rows[("COMPRA WEB", -2500000.0)]["auto_description"] == "Rango"
        assert rows[("COMPRA WEB", -1234.56)]["auto_description"] == "Dolares"
        assert rows[("COMPRA WEB", -999999.0)]["auto_description"] == "General"
        assert changed == 0


def _assign(conn, txn_id, code):
    """A manual write of the assigned rubro, as the web PATCH route does."""
    conn.execute(
        "UPDATE transactions SET assigned_merchant_category_code = %s WHERE id = %s",
        (code, txn_id),
    )


def _rubro(conn, txn_id):
    """The effective rubro, through the one SQL definition readers use."""
    return conn.execute(
        "SELECT transaction_merchant_category(t) AS code FROM transactions t WHERE id = %s",
        (txn_id,),
    ).fetchone()["code"]


class TestAssignedMerchantCategory:
    """V060: an assigned rubro fills the gap a source left; the source code wins."""

    ASSIGN = {"set_merchant_category": "5812"}

    def test_the_action_fills_a_row_without_a_source_code(self, db_conn, product):
        """The automation writes the assigned column and its provenance only."""
        rule = _automation(db_conn, [_desc("contains", "compra")], self.ASSIGN)

        row = _txn(db_conn, product)

        assert row["merchant_category_code"] is None
        assert row["assigned_merchant_category_code"] == "5812"
        assert row["assigned_merchant_category_automation_id"] == rule
        assert _rubro(db_conn, row["id"]) == "5812"

    def test_the_action_is_blocked_on_a_row_with_a_source_code(self, db_conn, product):
        """A reported code is never shadowed; the preview says why."""
        _automation(db_conn, [_desc("contains", "compra")], self.ASSIGN)

        row = _txn(db_conn, product, merchant_category_code="5411")
        outcomes = _outcomes(
            db_conn, row["id"], [_desc("contains", "compra")], self.ASSIGN, 0, None
        )

        assert row["assigned_merchant_category_code"] is None
        assert _rubro(db_conn, row["id"]) == "5411"
        assert outcomes == [
            {"action": "set_merchant_category", "pending": False, "reason": "source_code"}
        ]

    def test_a_manual_edit_drops_provenance_and_survives_recompute(self, db_conn, product):
        """Set or cleared by hand, automations leave it alone from then on."""
        _automation(db_conn, [_desc("contains", "compra")], self.ASSIGN)
        assigned = _txn(db_conn, product)
        cleared = _txn(db_conn, product)

        _assign(db_conn, assigned["id"], "5411")
        _assign(db_conn, cleared["id"], None)
        _recompute(db_conn)
        mine, empty = _row(db_conn, assigned["id"]), _row(db_conn, cleared["id"])

        assert (
            mine["assigned_merchant_category_code"],
            empty["assigned_merchant_category_code"],
        ) == (
            "5411",
            None,
        )
        assert mine["assigned_merchant_category_automation_id"] is None
        assert empty["assigned_merchant_category_automation_id"] is None
        assert mine["assigned_merchant_category_is_manual"] is True
        assert empty["assigned_merchant_category_is_manual"] is True

    def test_recompute_resets_only_what_the_automation_owns(self, db_conn, product):
        """Deleting the automation clears its rubro and keeps a manual one."""
        rule = _automation(db_conn, [_desc("contains", "compra")], self.ASSIGN)
        owned = _txn(db_conn, product)
        manual = _txn(db_conn, product, description="PAGO SINTETICO")
        _assign(db_conn, manual["id"], "5411")
        scope = _scope(db_conn, rule)

        db_conn.execute("DELETE FROM automations WHERE id = %s", (rule,))
        _recompute(db_conn, scope)

        assert _row(db_conn, owned["id"])["assigned_merchant_category_code"] is None
        assert _row(db_conn, owned["id"])["assigned_merchant_category_automation_id"] is None
        assert _row(db_conn, manual["id"])["assigned_merchant_category_code"] == "5411"

    def test_a_later_source_code_wins_and_the_assigned_one_stays(self, db_conn, product):
        """A scrape that fills the source code makes it effective; the
        automation's value stays stored (inactive) with its provenance."""
        rule = _automation(db_conn, [_desc("contains", "compra")], self.ASSIGN)
        stored = _txn(db_conn, product)
        scraped = ScrapedTransaction(
            institution="banchile",
            product_kind="credit_card",
            description=stored["description"],
            amount=stored["amount"],
            transaction_date=DAY,
            external_id="SINTETICO-0002",
            merchant_category_code="5411",
        )

        writer._fill_stored_row(db_conn, stored["id"], scraped)
        _recompute(db_conn, _scope(db_conn, rule))
        row = _row(db_conn, stored["id"])

        assert row["merchant_category_code"] == "5411"
        assert row["assigned_merchant_category_code"] == "5812"
        assert row["assigned_merchant_category_automation_id"] == rule
        assert _rubro(db_conn, stored["id"]) == "5411"

    @pytest.mark.parametrize("code", ["0001", "9998"])
    def test_an_unknown_code_is_rejected(self, db_conn, product, code):
        """Neither an automation nor a manual edit can assign an unlisted code."""
        row = _txn(db_conn, product)

        with pytest.raises(psycopg.errors.CheckViolation):
            _automation(db_conn, [_desc("contains", "compra")], {"set_merchant_category": code})
        with pytest.raises(psycopg.errors.CheckViolation):
            _assign(db_conn, row["id"], code)

    def test_a_brand_code_is_known(self, db_conn, product):
        """3000-3999 codes are valid without a row of their own (V058)."""
        row = _txn(db_conn, product)

        _assign(db_conn, row["id"], "3005")

        assert _rubro(db_conn, row["id"]) == "3005"

    def test_a_row_with_a_source_code_takes_no_new_assigned_code(self, db_conn, product):
        """The DB refuses what the PATCH route refuses."""
        row = _txn(db_conn, product, merchant_category_code="5411")

        with pytest.raises(psycopg.errors.CheckViolation) as raised:
            _assign(db_conn, row["id"], "5812")
        # The web route maps this constraint to a 400 when a scrape races its check.
        assert raised.value.diag.constraint_name == "chk_transactions_assigned_merchant_category"

    def test_the_condition_matches_the_assigned_rubro(self, db_conn, product):
        """A manual rubro feeds the rubro condition on the next recompute."""
        _automation(
            db_conn, [{"field": "merchant_category_code", "values": ["5812"]}], _label("Comida")
        )
        row = _txn(db_conn, product)

        _assign(db_conn, row["id"], "5812")
        _recompute(db_conn, [row["id"]])

        assert _row(db_conn, row["id"])["auto_description"] == "Comida"

    def test_a_group_condition_matches_an_assigned_rubro(self, db_conn, product):
        """V059's group tokens test the effective rubro too."""
        _automation(
            db_conn,
            [{"field": "merchant_category_code", "values": ["group:restaurantes"]}],
            _label("Comida"),
        )
        row = _txn(db_conn, product)
        other = _txn(db_conn, product)

        _assign(db_conn, row["id"], "5812")
        _assign(db_conn, other["id"], "5411")
        _recompute(db_conn, [row["id"], other["id"]])

        assert _row(db_conn, row["id"])["auto_description"] == "Comida"
        assert _row(db_conn, other["id"])["auto_description"] is None

    def test_an_automation_rubro_never_feeds_a_condition(self, db_conn, product):
        """No chaining: conditions see the row as it was before the pass."""
        _automation(db_conn, [_desc("contains", "compra")], self.ASSIGN, priority=10)
        _automation(
            db_conn, [{"field": "merchant_category_code", "values": ["5812"]}], _label("Comida")
        )

        row = _txn(db_conn, product)
        _recompute(db_conn, [row["id"]])

        assert _row(db_conn, row["id"])["assigned_merchant_category_code"] == "5812"
        assert _row(db_conn, row["id"])["auto_description"] is None

    def test_blocked_outcomes_name_their_reason(self, db_conn, product):
        """Manual and already-assigned rows report why the action skips them."""
        manual = _txn(db_conn, product, assigned_merchant_category_is_manual=True)
        filled = _txn(db_conn, product)
        _assign(db_conn, filled["id"], "5411")
        db_conn.execute(
            "UPDATE transactions SET assigned_merchant_category_is_manual = false WHERE id = %s",
            (filled["id"],),
        )

        reasons = [
            _outcomes(db_conn, txn, [_desc("contains", "compra")], self.ASSIGN, 0, None)[0][
                "reason"
            ]
            for txn in (manual["id"], filled["id"])
        ]

        assert reasons == ["manual", "not_empty"]

    def test_an_inactive_value_reports_the_source_code_not_its_owner(self, db_conn, product):
        """Another automation's stored value on a source row is not an outranking."""
        _automation(db_conn, [_desc("contains", "compra")], self.ASSIGN, priority=10)
        row = _txn(db_conn, product)
        db_conn.execute(
            "UPDATE transactions SET merchant_category_code = '5411' WHERE id = %s", (row["id"],)
        )

        outcomes = _outcomes(
            db_conn,
            row["id"],
            [_desc("contains", "compra")],
            {"set_merchant_category": "5814"},
            0,
            None,
        )

        assert outcomes[0]["reason"] == "source_code"

    def test_a_pending_assignment_is_previewed(self, db_conn, product):
        """A row with no code at all would take the rubro."""
        row = _txn(db_conn, product)

        outcomes = _outcomes(
            db_conn, row["id"], [_desc("contains", "compra")], self.ASSIGN, 0, None
        )

        assert outcomes == [{"action": "set_merchant_category", "pending": True}]

    def test_the_migration_reapplies_without_changes(self, db_conn, product):
        """V060 is idempotent: rerunning it keeps rows and automations valid."""
        rule = _automation(db_conn, [_desc("contains", "compra")], self.ASSIGN)
        row = _txn(db_conn, product)

        db_conn.execute((MIGRATIONS_DIR / "V060__assigned_merchant_category.sql").read_bytes())

        assert _row(db_conn, row["id"]) == row
        assert _scope(db_conn, rule) == [row["id"]]
