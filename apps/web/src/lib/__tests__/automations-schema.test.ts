import { describe, expect, it } from "vitest";
import {
  aliasPreset,
  actionsSchema,
  automationDefinitionSchema,
  categoryPreset,
  conditionSchema,
  createAutomationSchema,
  internalTransferPreset,
  summarizeAutomation,
  updateAutomationSchema,
  type AutomationCondition,
} from "@/lib/automations";

// The automation schemas mirror V052's automation_definition_is_valid; the
// summary and the presets are what the UI shows and prefills. Every id,
// description and amount is synthetic (see the repo's personal data policy).

const CATEGORY_ID = "11111111-1111-4111-8111-111111111111";
const PRODUCT_ID = "22222222-2222-4222-8222-222222222222";

function issuePath(schema: { safeParse: (v: unknown) => { success: boolean; error?: { issues: { path: PropertyKey[] }[] } } }, value: unknown) {
  const parsed = schema.safeParse(value);
  expect(parsed.success).toBe(false);
  return parsed.error!.issues[0].path.join(".");
}

describe("conditionSchema", () => {
  it.each<[string, unknown]>([
    ["description", { field: "description", op: "starts_with", value: " COMERCIO " }],
    ["amount", { field: "amount", min: 1000000, max: 2500000, currency: "clp", abs: true }],
    ["direction", { field: "direction", value: "income" }],
    ["currency", { field: "currency", values: ["usd", "USD", "CLP"] }],
    ["product", { field: "product", values: [PRODUCT_ID.toUpperCase()] }],
    ["institution", { field: "institution", values: ["banco-de-prueba"] }],
    ["product_kind", { field: "product_kind", values: ["credit_card"] }],
    ["date_range", { field: "date_range", from: "2026-01-01", to: null }],
    ["day_of_month", { field: "day_of_month", from: 1, to: 5 }],
    ["weekday", { field: "weekday", values: [1, 7] }],
    ["location", { field: "location", subfield: "country", op: "exact", value: "Chile" }],
    ["category empty", { field: "category", op: "is_empty" }],
    ["category in", { field: "category", op: "in", values: [CATEGORY_ID] }],
  ])("accepts a %s condition", (_name, value) => {
    expect(conditionSchema.safeParse(value).success).toBe(true);
  });

  it("normalizes text, currencies, ids and lists", () => {
    expect(
      conditionSchema.parse({ field: "description", op: "exact", value: "  COMERCIO\t " })
    ).toEqual({ field: "description", op: "exact", value: "COMERCIO\t" });
    expect(conditionSchema.parse({ field: "currency", values: ["usd", "USD", "clp"] })).toEqual({
      field: "currency",
      values: ["USD", "CLP"],
    });
    expect(
      conditionSchema.parse({ field: "product", values: [PRODUCT_ID.toUpperCase()] })
    ).toEqual({ field: "product", values: [PRODUCT_ID] });
    // A null bound reads as absent, so the stored JSON has no null keys.
    expect(
      JSON.stringify(
        conditionSchema.parse({ field: "amount", min: null, max: 999999.999, currency: "CLP" })
      )
    ).toBe('{"field":"amount","max":1000000,"currency":"CLP"}');
  });

  it.each<[string, unknown, string]>([
    ["an unknown field", { field: "merchant", value: "x" }, "field"],
    ["a blank description", { field: "description", op: "exact", value: "   " }, "value"],
    ["an unknown op", { field: "description", op: "like", value: "x" }, "op"],
    ["an amount without bounds", { field: "amount", currency: "CLP" }, "min"],
    ["an amount without currency", { field: "amount", min: 1 }, "currency"],
    ["min above max", { field: "amount", min: 2500000, max: 1000000, currency: "CLP" }, "max"],
    ["an empty list", { field: "currency", values: [] }, "values"],
    ["a bad product id", { field: "product", values: ["producto"] }, "values.0"],
    ["an unknown kind", { field: "product_kind", values: ["piggy_bank"] }, "values.0"],
    ["an impossible date", { field: "date_range", from: "2026-02-30" }, "from"],
    ["year 0000", { field: "date_range", from: "0000-01-01" }, "from"],
    ["a year below 1000", { field: "date_range", to: "0999-12-31" }, "to"],
    ["from after to", { field: "date_range", from: "2026-02-01", to: "2026-01-01" }, "to"],
    ["day 32", { field: "day_of_month", from: 1, to: 32 }, "to"],
    ["day 1.5", { field: "day_of_month", from: 1.5 }, "from"],
    ["weekday 0", { field: "weekday", values: [0] }, "values.0"],
    ["a location op", { field: "location", subfield: "city", op: "starts_with", value: "x" }, "op"],
    ["category in without values", { field: "category", op: "in" }, "values"],
  ])("rejects %s on %s", (_name, value, path) => {
    expect(issuePath(conditionSchema, value)).toBe(path);
  });
});

describe("actionsSchema", () => {
  it("keeps a location's given parts, trimmed", () => {
    expect(actionsSchema.parse({ set_location: { city: " Santiago ", country: "Chile" } })).toEqual(
      { set_location: { city: "Santiago", country: "Chile" } }
    );
  });

  it("keeps the set actions", () => {
    expect(
      actionsSchema.parse({
        set_category: CATEGORY_ID.toUpperCase(),
        set_description: " Comercio de prueba ",
        set_note: "nota",
        mark_internal_transfer: true,
      })
    ).toEqual({
      set_category: CATEGORY_ID,
      set_description: "Comercio de prueba",
      set_note: "nota",
      mark_internal_transfer: true,
    });
  });

  it.each<[string, unknown]>([
    ["no action", {}],
    ["an unknown action", { set_colour: "red" }],
    ["mark_internal_transfer false", { mark_internal_transfer: false }],
    ["a blank note", { set_note: "  " }],
    ["an empty location", { set_location: {} }],
    ["a blank location part", { set_location: { city: " " } }],
    ["an unknown location part", { set_location: { street: "x" } }],
    ["a too long location part", { set_location: { name: "x".repeat(501) } }],
  ])("rejects %s", (_name, value) => {
    expect(actionsSchema.safeParse(value).success).toBe(false);
  });
});

describe("automation bodies", () => {
  it("defaults the definition and the create flags", () => {
    expect(
      createAutomationSchema.parse({
        name: " Prueba ",
        conditions: [{ field: "direction", value: "expense" }],
        actions: { set_note: "nota" },
      })
    ).toEqual({
      name: "Prueba",
      matchMode: "all",
      priority: 0,
      enabled: true,
      preset: null,
      applyToExisting: true,
      conditions: [{ field: "direction", value: "expense" }],
      actions: { set_note: "nota" },
    });
  });

  it("rejects an empty condition list and a fractional priority", () => {
    expect(
      issuePath(automationDefinitionSchema, { conditions: [], actions: { set_note: "x" } })
    ).toBe("conditions");
    expect(
      issuePath(automationDefinitionSchema, {
        conditions: [{ field: "direction", value: "income" }],
        actions: { set_note: "x" },
        priority: 1.5,
      })
    ).toBe("priority");
  });

  it("needs at least one field on a patch, recompute alone is not one", () => {
    expect(updateAutomationSchema.safeParse({ recompute: false }).success).toBe(false);
    expect(updateAutomationSchema.parse({ enabled: false })).toEqual({
      enabled: false,
      recompute: true,
    });
  });
});

describe("presets", () => {
  it("builds the three preset drafts", () => {
    expect(aliasPreset({ description: " COMERCIO EJEMPLO ", alias: "Comercio" })).toEqual({
      name: "COMERCIO EJEMPLO → Comercio",
      preset: "alias",
      matchMode: "all",
      conditions: [{ field: "description", op: "exact", value: "COMERCIO EJEMPLO" }],
      actions: { set_description: "Comercio" },
      priority: 0,
    });
    expect(
      categoryPreset({ description: "comercio", categoryId: CATEGORY_ID, categoryName: "Comida" })
    ).toMatchObject({
      name: "comercio → Comida",
      preset: "category",
      conditions: [{ field: "description", op: "contains", value: "comercio" }],
      actions: { set_category: CATEGORY_ID },
    });
    expect(internalTransferPreset({ description: "TRASPASO" })).toMatchObject({
      preset: "internal_transfer",
      conditions: [{ field: "description", op: "contains", value: "TRASPASO" }],
      actions: { mark_internal_transfer: true },
    });
  });

  it("adds an amount condition to an alias and drafts that pass the schema", () => {
    const draft = aliasPreset({
      description: "COMERCIO",
      alias: "Comercio",
      amount: { min: 999999, max: 999999, currency: "clp" },
    });
    expect(draft.conditions[1]).toMatchObject({ field: "amount", currency: "CLP" });
    expect(createAutomationSchema.safeParse(draft).success).toBe(true);
  });

  it("clips a long generated name to the column limit", () => {
    const draft = aliasPreset({ description: "x".repeat(300), alias: "y" });
    expect(draft.name.length).toBe(200);
    expect(createAutomationSchema.safeParse(draft).success).toBe(true);
  });
});

describe("summarizeAutomation", () => {
  const lookups = {
    categoryName: (id: string) => (id === CATEGORY_ID ? "Comida" : undefined),
    productName: (id: string) => (id === PRODUCT_ID ? "Tarjeta 1234" : undefined),
  };

  it("reads the conditions and the actions in Spanish", () => {
    const conditions: AutomationCondition[] = [
      { field: "description", op: "contains", value: "COMERCIO" },
      { field: "day_of_month", from: 1, to: 5 },
    ];
    expect(
      summarizeAutomation(
        { matchMode: "all", conditions, actions: { set_category: CATEGORY_ID, set_note: "nota" } },
        lookups
      )
    ).toBe('Descripción contiene "COMERCIO" y día del mes 1 a 5 → Categoría Comida, Nota "nota"');
  });

  it("joins with o for any and names products, amounts and weekdays", () => {
    expect(
      summarizeAutomation(
        {
          matchMode: "any",
          conditions: [
            { field: "product", values: [PRODUCT_ID] },
            { field: "amount", min: 1000000, max: 1000000, currency: "CLP" },
            { field: "weekday", values: [5, 1] },
            { field: "category", op: "is_empty" },
          ],
          actions: { set_description: "Arriendo", mark_internal_transfer: true },
        },
        lookups
      )
    ).toBe(
      'Producto Tarjeta 1234 o monto igual a 1.000.000 CLP o día de la semana lunes o viernes o sin categoría → Descripción "Arriendo", Transferencia interna'
    );
  });

  it("names unknown ids instead of failing", () => {
    expect(
      summarizeAutomation({
        matchMode: "all",
        conditions: [{ field: "date_range", from: "2026-01-01" }],
        actions: { set_category: CATEGORY_ID },
      })
    ).toBe("Fecha desde 01-01-2026 → Categoría desconocida");
  });
});
