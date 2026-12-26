"""V061 against a real PostgreSQL: rows stored under the CSV import's old
truncated key get the full-hash key the web import now computes.

Skipped unless TEST_DATABASE_URL is set (see conftest.py). Every description,
date and amount is synthetic.
"""

import base64
import hashlib

import pytest

from tests.conftest import MIGRATIONS_DIR

V061 = MIGRATIONS_DIR / "V061__csv_import_full_hash_keys.sql"
DATE = "2026-03-05"


def _old_key(description: str, amount: int = -999999) -> str:
    raw = f"{DATE}|{description}|{amount}".encode()
    return "csv_" + base64.urlsafe_b64encode(raw).decode().rstrip("=")[:24]


def _new_key(description: str, amount: int = -999999, occurrence: int = 0) -> str:
    raw = f"{DATE}|{description}|{amount}".encode()
    return f"csv_{hashlib.sha256(raw).hexdigest()}_{occurrence}"


class TestCsvImportKeys:
    @pytest.fixture
    def product_id(self, db_conn):
        """A checking product to hold the seeded rows."""
        return self._product(db_conn, "checking")

    @staticmethod
    def _product(conn, slug: str):
        account = conn.execute(
            "INSERT INTO accounts (user_id, institution_id) "
            "SELECT u.id, i.id FROM users u, institutions i WHERE i.slug = 'banchile' "
            "LIMIT 1 ON CONFLICT (user_id, institution_id, name) "
            "DO UPDATE SET name = EXCLUDED.name RETURNING id"
        ).fetchone()
        return conn.execute(
            "INSERT INTO products (account_id, name, slug, kind, currency, external_ref) "
            "VALUES (%s, 'Cuenta 00-000-00000-01', %s, 'checking', 'CLP', %s) RETURNING id",
            (account["id"], slug, slug),
        ).fetchone()["id"]

    @staticmethod
    def _seed(conn, product_id, description, external_id, **extra):
        row = {
            "product_id": product_id,
            "description": description,
            "external_id": external_id,
            "amount": -999999,
            "transaction_date": DATE,
            "source": "csv_import",
            "deleted_at": None,
            **extra,
        }
        return conn.execute(
            "INSERT INTO transactions (product_id, description, external_id, amount, "
            "transaction_date, source, deleted_at) VALUES (%(product_id)s, %(description)s, "
            "%(external_id)s, %(amount)s, %(transaction_date)s, %(source)s, %(deleted_at)s) "
            "RETURNING id",
            row,
        ).fetchone()["id"]

    @staticmethod
    def _rekey(conn) -> dict:
        conn.execute(V061.read_bytes())
        return {
            row["id"]: row["external_id"]
            for row in conn.execute("SELECT id, external_id FROM transactions").fetchall()
        }

    @pytest.mark.parametrize(
        "description",
        [
            pytest.param("COMPRA SUPERMERCADO DEMO", id="long"),
            pytest.param("LUZ", id="amount-partly-in-the-old-key"),
            pytest.param("COMPRÁ ÑUÑOA DEMO", id="cut-inside-an-accent"),
            pytest.param("PAGO|DEMO", id="contains-the-delimiter"),
            pytest.param("¿?>>~~ DEMO", id="url-safe-characters"),
        ],
    )
    def test_rekeys_an_old_row(self, db_conn, product_id, description):
        """The new key matches the one the import computes for the same row."""
        row_id = self._seed(db_conn, product_id, description, _old_key(description))

        assert self._rekey(db_conn)[row_id] == _new_key(description)

    def test_matches_the_web_implementation(self, db_conn, product_id):
        """Same literal as csv-import-key.test.ts."""
        description = "COMPRA ÑUÑOA DEMO"
        row_id = self._seed(db_conn, product_id, description, _old_key(description))

        assert self._rekey(db_conn)[row_id] == (
            "csv_e74b614cc9bd17249a84119c37c7494cdf0574124a55fd9bfadf882cccc49d78_0"
        )

    def test_rekeys_the_shortest_old_key(self, db_conn, product_id):
        """A key shorter than 24 characters (nothing cut) is recognized too."""
        row_id = self._seed(db_conn, product_id, "A", _old_key("A", 1), amount=1)

        assert self._rekey(db_conn)[row_id] == _new_key("A", 1)

    def test_soft_deleted_row_is_rekeyed_and_stays_deleted(self, db_conn, product_id):
        """A tombstone keeps blocking the import of its row."""
        row_id = self._seed(
            db_conn, product_id, "COMPRA DEMO", _old_key("COMPRA DEMO"), deleted_at="2026-03-06"
        )

        assert self._rekey(db_conn)[row_id] == _new_key("COMPRA DEMO")
        deleted = db_conn.execute("SELECT deleted_at FROM transactions").fetchone()
        assert deleted["deleted_at"] is not None

    def test_edited_date_uses_the_original(self, db_conn, product_id):
        """The date in the file is read back from the old key."""
        row_id = self._seed(
            db_conn,
            product_id,
            "COMPRA DEMO",
            _old_key("COMPRA DEMO"),
            transaction_date="2026-04-01",
        )

        assert self._rekey(db_conn)[row_id] == _new_key("COMPRA DEMO")

    def test_slashed_date_keys_like_the_importer(self, db_conn, product_id):
        """The first imports keyed a YYYY/MM/DD date as the file wrote it."""
        raw = f"{DATE.replace('-', '/')}|COMPRA DEMO|-999999".encode()
        old_key = "csv_" + base64.urlsafe_b64encode(raw).decode().rstrip("=")[:24]
        row_id = self._seed(db_conn, product_id, "COMPRA DEMO", old_key)

        assert self._rekey(db_conn)[row_id] == _new_key("COMPRA DEMO")

    def test_edited_amount_follows_the_current_one(self, db_conn, product_id):
        """The known limit: nothing records the original amount."""
        row_id = self._seed(
            db_conn, product_id, "COMPRA DEMO", _old_key("COMPRA DEMO"), amount=-1000000
        )

        assert self._rekey(db_conn)[row_id] == _new_key("COMPRA DEMO", -1000000)

    def test_provably_edited_amount_keeps_the_old_key(self, db_conn, product_id):
        """A short description leaves the amount's first digits in the old key."""
        row_id = self._seed(db_conn, product_id, "LUZ", _old_key("LUZ"), amount=-1000000)

        assert self._rekey(db_conn)[row_id] == _old_key("LUZ")

    def test_escaped_quotes_key_like_the_new_parser(self, db_conn, product_id):
        """The old parser stored an escaped quote doubled; the new one does not."""
        stored = 'COMERCIO ""SINTETICO""'
        row_id = self._seed(db_conn, product_id, stored, _old_key(stored))

        assert self._rekey(db_conn)[row_id] == _new_key('COMERCIO "SINTETICO"')

    def test_same_row_in_two_products(self, db_conn, product_id):
        """Keys are unique per product, so both copies are the first of theirs."""
        key = _old_key("COMPRA DEMO")
        first = self._seed(db_conn, product_id, "COMPRA DEMO", key)
        other = self._product(db_conn, "checking-2")
        second = self._seed(db_conn, other, "COMPRA DEMO", key)

        keys = self._rekey(db_conn)

        assert keys[first] == keys[second] == _new_key("COMPRA DEMO")

    @pytest.mark.parametrize(
        ("source", "external_id"),
        [
            pytest.param("manual", None, id="manual"),
            pytest.param("scraper_banchile", _old_key("COMPRA DEMO"), id="other-source"),
            pytest.param("csv_import", "csv_" + "x" * 24, id="not-an-old-key"),
            pytest.param("csv_import", _new_key("COMPRA DEMO", occurrence=1), id="new-key"),
        ],
    )
    def test_leaves_other_rows_alone(self, db_conn, product_id, source, external_id):
        """Only rows the old import wrote are touched."""
        row_id = self._seed(db_conn, product_id, "COMPRA DEMO", external_id, source=source)

        assert self._rekey(db_conn)[row_id] == external_id

    def test_row_already_imported_under_the_new_key(self, db_conn, product_id):
        """An import that ran before the migration does not make it fail."""
        old = self._seed(db_conn, product_id, "COMPRA DEMO", _old_key("COMPRA DEMO"))
        new = self._seed(db_conn, product_id, "COMPRA DEMO", _new_key("COMPRA DEMO"))

        keys = self._rekey(db_conn)

        assert keys == {old: _old_key("COMPRA DEMO"), new: _new_key("COMPRA DEMO")}

    def test_is_idempotent(self, db_conn, product_id):
        """A second run changes nothing."""
        self._seed(db_conn, product_id, "COMPRA DEMO", _old_key("COMPRA DEMO"))

        assert self._rekey(db_conn) == self._rekey(db_conn)
