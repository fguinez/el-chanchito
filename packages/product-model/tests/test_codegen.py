"""Tests for the artifact generator: committed output must never drift."""

import importlib.util
from pathlib import Path

import pytest
from pydantic import BaseModel, Field

PACKAGE_ROOT = Path(__file__).resolve().parent.parent

_spec = importlib.util.spec_from_file_location(
    "product_model_generate", PACKAGE_ROOT / "scripts" / "generate.py"
)
assert _spec is not None and _spec.loader is not None
generate = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(generate)

ARTIFACTS = (
    Path("generated") / "product-model.schema.json",
    Path("generated") / "index.ts",
    Path("PRODUCTS.md"),
)


@pytest.mark.parametrize("artifact", ARTIFACTS, ids=lambda path: path.name)
def test_committed_artifact_matches_generator_output(artifact, tmp_path):
    """Regenerating into a tmp dir reproduces the committed artifact exactly."""
    generate.generate(tmp_path)

    fresh = (tmp_path / artifact).read_text(encoding="utf-8")
    committed = (PACKAGE_ROOT / artifact).read_text(encoding="utf-8")
    assert fresh == committed, f"{artifact} drifted; run `make product-model-generate`"


def test_generated_ts_marks_nullable_optionals():
    """Nullable optional fields must emit `field?: T | null;` in index.ts."""
    index_ts = (PACKAGE_ROOT / "generated" / "index.ts").read_text(encoding="utf-8")

    assert "last4?: string | null;" in index_ts
    assert "account_number?: string | null;" in index_ts


def test_generator_raises_on_unsupported_construct():
    """Constructs outside the closed set (here a list of objects) must fail
    generation loudly."""

    class Tag(BaseModel):
        label: str

    class Unsupported(BaseModel):
        tags: list[Tag]

    with pytest.raises(generate.UnsupportedSchemaError):
        generate._emit_interface(Unsupported)


def test_generator_maps_scalar_lists_and_datetimes():
    """A list of scalars becomes `T[]` and a datetime an ISO string."""
    index_ts = (PACKAGE_ROOT / "generated" / "index.ts").read_text(encoding="utf-8")
    products_md = (PACKAGE_ROOT / "PRODUCTS.md").read_text(encoding="utf-8")

    assert "  tags?: string[] | null;" in index_ts
    assert "  unit_price_as_of?: string | null;" in index_ts
    assert "| `tags` | `list[str]?` |" in products_md
    assert "| `unit_price_as_of` | `datetime?` |" in products_md


def test_generator_raises_on_a_list_metric():
    """A metric is one observed value, so a list metric must fail loudly."""

    class Listed(BaseModel):
        units: list[float] = Field(json_schema_extra={"denomination": "count"})

    with pytest.raises(generate.UnsupportedSchemaError, match="cannot be lists"):
        generate._metric_denominations(Listed)


def test_generated_ts_exports_metric_fields():
    """METRIC_FIELDS maps each kind's numeric metrics to a denomination."""
    index_ts = (PACKAGE_ROOT / "generated" / "index.ts").read_text(encoding="utf-8")

    assert 'export type MetricDenomination = "currency" | "percent" | "count";' in index_ts
    assert "export const METRIC_FIELDS: Record<" in index_ts
    assert '    owed: { denomination: "currency" },' in index_ts
    assert '    installments_paid: { denomination: "count" },' in index_ts
    assert '    var_daily_pct: { denomination: "percent" },' in index_ts
    assert "  debit_card: {}," in index_ts
    assert "reported_as_of: { denomination" not in index_ts


def test_generator_raises_on_unmarked_numeric_metric():
    """A numeric metric field without a denomination marker must fail loudly."""

    class Unmarked(BaseModel):
        balance: int

    with pytest.raises(generate.UnsupportedSchemaError):
        generate._metric_denominations(Unmarked)


def test_generator_raises_on_invalid_denomination_marker():
    """A numeric metric field with an unknown denomination value must fail loudly."""

    class Misdenominated(BaseModel):
        balance: int = Field(json_schema_extra={"denomination": "currncy"})

    with pytest.raises(generate.UnsupportedSchemaError):
        generate._metric_denominations(Misdenominated)


def test_generated_ts_exports_display_families():
    """PRODUCT_FAMILIES, KIND_INFO.family and FAMILY_INFO come from the registry."""
    index_ts = (PACKAGE_ROOT / "generated" / "index.ts").read_text(encoding="utf-8")

    assert "export const PRODUCT_FAMILIES = [" in index_ts
    assert "export type ProductFamily = (typeof PRODUCT_FAMILIES)[number];" in index_ts
    assert 'labelEs: "Cuenta corriente", family: "cash" },' in index_ts
    assert "export const FAMILY_INFO: Record<" in index_ts
    assert (
        '      { key: "utilizado", labelEs: "Utilizado", source: "metric", '
        'field: "owed", format: "currency", align: "right", optional: false, '
        "signed: false },"
    ) in index_ts


def test_products_md_documents_display_families():
    """PRODUCTS.md carries the display families section and per-kind family."""
    products_md = (PACKAGE_ROOT / "PRODUCTS.md").read_text(encoding="utf-8")

    assert "## Display families" in products_md
    assert "### Tarjetas y líneas de crédito (`revolving_credit`)" in products_md
    assert "family: **revolving_credit**" in products_md
