"""Standard rubro groups (V058) against a real PostgreSQL: every listed
merchant category code belongs to a group that exists, merchant_category_group()
resolves listed, range and unknown codes, and the migration re-applies cleanly.

Skipped unless TEST_DATABASE_URL is set (see conftest.py).
"""

import re

import psycopg
import pytest

from tests.conftest import MIGRATIONS_DIR

V058 = MIGRATIONS_DIR / "V058__merchant_category_groups.sql"
WEB_CATEGORIES = MIGRATIONS_DIR.parents[2] / "apps" / "web" / "src" / "lib" / "categories.ts"


def _web_icon_names() -> set[str]:
    """The icons the dashboard can render: CATEGORY_ICON_NAMES in lib/categories.ts."""
    source = WEB_CATEGORIES.read_text()
    block = re.search(r"CATEGORY_ICON_NAMES = \[(.*?)\] as const", source, re.S)
    assert block is not None
    return set(re.findall(r'"([a-z0-9-]+)"', block.group(1)))


class TestMerchantCategoryGroups:
    @staticmethod
    def _mapping(conn) -> dict[str, str]:
        rows = conn.execute("SELECT code, group_slug FROM merchant_category_codes").fetchall()
        return {row["code"]: row["group_slug"] for row in rows}

    @staticmethod
    def _groups(conn) -> list[dict]:
        return conn.execute("SELECT * FROM merchant_category_groups ORDER BY slug").fetchall()

    def test_every_listed_code_has_an_existing_group(self, db_conn):
        orphans = db_conn.execute(
            "SELECT c.code FROM merchant_category_codes c "
            "LEFT JOIN merchant_category_groups g ON g.slug = c.group_slug "
            "WHERE g.slug IS NULL"
        ).fetchall()
        assert orphans == []
        assert len(self._mapping(db_conn)) > 0

    def test_a_code_without_a_group_is_rejected(self, db_conn):
        with pytest.raises(psycopg.errors.NotNullViolation):
            db_conn.execute(
                "INSERT INTO merchant_category_codes (code, label) VALUES ('0001', 'Rubro de prueba')"
            )

    def test_groups_are_ordered_with_otros_last_and_neutral(self, db_conn):
        groups = db_conn.execute(
            "SELECT slug, color FROM merchant_category_groups ORDER BY sort_order"
        ).fetchall()
        assert groups[-1] == {"slug": "otros", "color": "#94a3b8"}
        colors = [group["color"] for group in groups]
        assert len(set(colors)) == len(colors)
        # "Sin rubro" (no code at all) uses the uncategorized color.
        assert "#cbd5e1" not in colors

    @pytest.mark.parametrize(
        ("code", "group"),
        [
            ("5411", "supermercados"),
            ("5812", "restaurantes"),
            ("5541", "combustibles"),
            ("0742", "mascotas"),
            ("7995", "juegos-de-azar"),
            ("3000", "viajes"),
            ("3005", "viajes"),
            ("3999", "viajes"),
            ("0001", "otros"),
            (None, None),
            ("54a1", None),
            ("541", None),
            ("54111", None),
        ],
    )
    def test_merchant_category_group(self, db_conn, code, group):
        row = db_conn.execute(
            "SELECT merchant_category_group(%s::text) AS slug", (code,)
        ).fetchone()
        assert row is not None
        assert row["slug"] == group

    def test_every_group_icon_renders_in_the_dashboard(self, db_conn):
        icons = {
            row["icon"]
            for row in db_conn.execute(
                "SELECT icon FROM merchant_category_groups WHERE icon IS NOT NULL"
            ).fetchall()
        }

        assert icons - _web_icon_names() == set()

    def test_unlisted_code_used_by_the_default_case_is_not_seeded(self, db_conn):
        assert "0001" not in self._mapping(db_conn)

    def test_migration_reapplies_without_changes(self, db_conn):
        before = (self._mapping(db_conn), self._groups(db_conn))
        db_conn.execute(V058.read_bytes())
        assert (self._mapping(db_conn), self._groups(db_conn)) == before
