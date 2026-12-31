"""V063 against a real PostgreSQL: a variación's month becomes its end date.

Skipped unless TEST_DATABASE_URL is set (see conftest.py). All data is synthetic.
"""

import pytest

from tests.conftest import MIGRATIONS_DIR

V062 = MIGRATIONS_DIR / "V062__monitor_adjustment_effective_month.sql"
V063 = MIGRATIONS_DIR / "V063__monitor_adjustment_end_date.sql"


class TestAdjustmentEndDate:
    @staticmethod
    def _seed(conn, transaction_date: str, effective_month: str | None) -> None:
        account = conn.execute(
            "INSERT INTO accounts (user_id, institution_id) "
            "SELECT u.id, i.id FROM users u, institutions i WHERE i.slug = 'banchile' "
            "LIMIT 1 ON CONFLICT (user_id, institution_id, name) "
            "DO UPDATE SET name = EXCLUDED.name RETURNING id"
        ).fetchone()
        product = conn.execute(
            "INSERT INTO products (account_id, name, slug, kind, currency) "
            "VALUES (%s, 'Cuenta demo', 'cuenta_demo', 'checking', 'CLP') RETURNING id",
            (account["id"],),
        ).fetchone()
        transaction = conn.execute(
            "INSERT INTO transactions (product_id, description, amount, transaction_date) "
            "VALUES (%s, 'COMPRA DEMO', -999999, %s) RETURNING id",
            (product["id"], transaction_date),
        ).fetchone()
        monitor = conn.execute(
            "INSERT INTO monitors (name, expression, thresholds) "
            "VALUES ('Monitor demo', '1', '[]') RETURNING id"
        ).fetchone()
        conn.execute(
            "INSERT INTO monitor_adjustments (monitor_id, transaction_id, effective_month) "
            "VALUES (%s, %s, %s)",
            (monitor["id"], transaction["id"], effective_month),
        )

    @pytest.mark.parametrize(
        ("transaction_date", "effective_month", "expected"),
        [
            pytest.param("2026-12-30", "2027-02-01", "2027-02-28", id="later-month"),
            pytest.param("2026-12-01", "2026-12-01", None, id="own-month"),
            pytest.param("2026-12-30", "2026-10-01", None, id="earlier-month"),
            pytest.param("2026-12-30", None, None, id="no-month"),
        ],
    )
    def test_converts_the_month(self, db_conn, transaction_date, effective_month, expected):
        """Running it twice, or V062 again before it, changes nothing more."""
        db_conn.execute(V062.read_bytes())
        self._seed(db_conn, transaction_date, effective_month)

        for migration in (V063, V063, V062, V063):
            db_conn.execute(migration.read_bytes())

        row = db_conn.execute("SELECT end_date::text FROM monitor_adjustments").fetchone()
        assert row["end_date"] == expected
