import { describe, expect, it } from "vitest";
import type { ApiAutomation, AutomationCondition } from "@/lib/automations";
import {
  apiIssues,
  buildAutomationBody,
  conditionRow,
  conditionToDraft,
  draftToConditionInput,
  emptyConditionDraft,
  formFromAutomation,
  inferPreset,
  issueMessage,
  parseNumberText,
  issuesAt,
  parseFormDefinition,
  presetForm,
  replaceConditionDraft,
  type AutomationForm,
  type ConditionDraft,
} from "@/lib/automations/form";
import { aliasesRedirectPath, formFromDeepLink } from "@/lib/automations/deep-link";

// The editor's form state and its round trip to the API body. Every id,
// description and amount is synthetic (see the repo's personal data policy).

const CATEGORY_ID = "11111111-1111-4111-8111-111111111111";
const PRODUCT_ID = "22222222-2222-4222-8222-222222222222";

const ALL_CONDITIONS: AutomationCondition[] = [
  { field: "description", op: "contains", value: "COMERCIO DE PRUEBA" },
  { field: "amount", min: -2500000, max: -1000000, currency: "CLP", abs: true },
  { field: "direction", value: "expense" },
  { field: "currency", values: ["CLP", "USD"] },
  { field: "product", values: [PRODUCT_ID] },
  { field: "institution", values: ["banco-ficticio"] },
  { field: "product_kind", values: ["credit_card"] },
  { field: "date_range", from: "2026-01-01", to: "2026-01-31" },
  { field: "day_of_month", from: 1, to: 5 },
  { field: "weekday", values: [1, 7] },
  { field: "location", subfield: "country", op: "exact", value: "Chile" },
  { field: "location", op: "near", latitude: -33, longitude: -70, radius_m: 500 },
  {
    field: "location",
    op: "near",
    latitude: -33.000001,
    longitude: -70,
    radius_m: 50000,
    label: "Tienda de ejemplo",
  },
  { field: "merchant_category_code", values: ["5812", "0742"] },
  { field: "category", op: "is_empty" },
  { field: "category", op: "in", values: [CATEGORY_ID] },
];

function automation(overrides: Partial<ApiAutomation> = {}): ApiAutomation {
  return {
    id: "33333333-3333-4333-8333-333333333333",
    name: "Prueba",
    enabled: true,
    priority: 5,
    matchMode: "any",
    conditions: ALL_CONDITIONS,
    actions: {
      set_category: CATEGORY_ID,
      set_description: "Comercio",
      set_note: "Nota de prueba",
      mark_internal_transfer: true,
    },
    preset: "custom",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("condition drafts", () => {
  it.each(ALL_CONDITIONS.map((c) => [c.field, c] as const))(
    "round-trips a %s condition",
    (_field, cond) => {
      const form = presetForm("custom");
      form.conditions = [conditionRow(conditionToDraft(cond))];
      form.actions.set_note = { on: true, value: "x" };
      const parsed = parseFormDefinition(form);
      expect(parsed.ok && parsed.definition.conditions[0]).toEqual(cond);
    }
  );

  it("drops blank bounds and keeps unreadable ones for the schema to name", () => {
    expect(
      draftToConditionInput({ field: "amount", min: " ", max: "999999", currency: "CLP", abs: false })
    ).toEqual({ field: "amount", min: undefined, max: 999999, currency: "CLP" });
    expect(
      draftToConditionInput({ field: "day_of_month", from: "abc", to: "" })
    ).toEqual({ field: "day_of_month", from: "abc", to: undefined });
  });

  it("starts every field from a blank the builder can show", () => {
    expect(emptyConditionDraft("amount")).toEqual({
      field: "amount",
      min: "",
      max: "",
      currency: "CLP",
      abs: false,
    });
    expect(emptyConditionDraft("merchant_category_code")).toEqual({
      field: "merchant_category_code",
      values: [],
    });
    expect(emptyConditionDraft("category")).toEqual({
      field: "category",
      op: "is_empty",
      values: [],
    });
  });
});

describe("formFromAutomation", () => {
  it("reads every field back into the same body", () => {
    const form = formFromAutomation(automation());
    expect(form.priority).toBe("5");
    expect(form.matchMode).toBe("any");
    const built = buildAutomationBody(form);
    expect(built.ok && built.body).toEqual({
      name: "Prueba",
      matchMode: "any",
      priority: 5,
      conditions: ALL_CONDITIONS,
      actions: automation().actions,
      preset: "custom",
    });
  });
});

describe("buildAutomationBody", () => {
  it("names a nameless preset as the preset builders do", () => {
    const form = presetForm("alias", { description: "COMPRA WEB 1234" });
    form.actions.set_description.value = "Supermercado";
    const built = buildAutomationBody(form);
    expect(built.ok && built.body).toMatchObject({
      name: "COMPRA WEB 1234 → Supermercado",
      preset: "alias",
      conditions: [{ field: "description", op: "exact", value: "COMPRA WEB 1234" }],
      actions: { set_description: "Supermercado" },
    });
  });

  it("names a nameless custom automation after its summary", () => {
    const form = presetForm("category", { description: "COMERCIO", categoryId: CATEGORY_ID });
    form.actions.set_note = { on: true, value: "Nota" };
    const built = buildAutomationBody(form, { categoryName: () => "Hogar" });
    expect(built.ok && built.body).toMatchObject({
      name: 'Descripción contiene "COMERCIO" → Categoría Hogar, Nota "Nota"',
      preset: "custom",
    });
    form.actions.set_note.on = false;
    const plain = buildAutomationBody(form, { categoryName: () => "Hogar" });
    expect(plain.ok && plain.body.name).toBe("COMERCIO → Hogar");
  });

  it("reports Spanish issues at the API's paths", () => {
    const form = presetForm("category");
    form.conditions.push(conditionRow({ field: "amount", min: "", max: "", currency: "CLP", abs: false }));
    form.priority = "1.5";
    const built = buildAutomationBody(form);
    expect(built.ok).toBe(false);
    const issues = built.ok ? [] : built.issues;
    expect(issuesAt(issues, "conditions[0]")).toEqual([
      { path: "conditions[0].value", message: "No puede quedar vacío" },
    ]);
    expect(issuesAt(issues, "conditions[1]")).toEqual([
      { path: "conditions[1].min", message: "Indica un mínimo, un máximo o ambos" },
    ]);
    expect(issuesAt(issues, "actions.set_category")[0].message).toBe("Elige una categoría");
    expect(issuesAt(issues, "priority")[0].message).toBe("Debe ser un número");
  });

  it("asks for an action when none is on", () => {
    const form = presetForm("custom", { description: "COMERCIO" });
    const built = buildAutomationBody(form);
    expect(built.ok ? [] : built.issues).toEqual([
      { path: "actions", message: "Activa al menos una acción" },
    ]);
  });
});

describe("inferPreset", () => {
  const description = { field: "description", op: "exact", value: "X" } as const;
  const amount = { field: "amount", min: 999999, max: 999999, currency: "CLP" } as const;

  it("keeps a preset while the definition keeps its shape", () => {
    expect(
      inferPreset("alias", {
        matchMode: "all",
        conditions: [description, amount],
        actions: { set_description: "Y" },
      })
    ).toBe("alias");
    expect(
      inferPreset("category", {
        matchMode: "all",
        conditions: [description],
        actions: { set_category: CATEGORY_ID },
      })
    ).toBe("category");
  });

  it("turns custom once it grows past the preset", () => {
    expect(
      inferPreset("alias", {
        matchMode: "all",
        conditions: [description],
        actions: { set_description: "Y", set_note: "Z" },
      })
    ).toBe("custom");
    expect(
      inferPreset("internal_transfer", {
        matchMode: "all",
        conditions: [description, amount],
        actions: { mark_internal_transfer: true },
      })
    ).toBe("custom");
  });
});

describe("apiIssues", () => {
  it("reads a 400 body's issues, translated", () => {
    expect(
      apiIssues({
        error: "conditions[0].currency: Must not be blank",
        field: "conditions[0].currency",
        issues: [{ path: "conditions[0].currency", message: "Must not be blank" }],
      })
    ).toEqual([{ path: "conditions[0].currency", message: "No puede quedar vacío" }]);
  });

  it("falls back to the error alone", () => {
    expect(apiIssues({ error: "Not found" })).toEqual([{ path: "", message: "Not found" }]);
    expect(apiIssues(null)).toEqual([]);
  });
});

describe("deep links", () => {
  function conditions(form: AutomationForm | null) {
    return form?.conditions.map((r) => r.draft);
  }

  it("opens an alias on the exact raw description", () => {
    const form = formFromDeepLink(
      new URLSearchParams({ new: "alias", description: "  COMPRA  WEB 1234 " })
    );
    expect(form?.preset).toBe("alias");
    expect(conditions(form)).toEqual([
      { field: "description", op: "exact", value: "  COMPRA  WEB 1234 " },
    ]);
    expect(form?.actions.set_description.on).toBe(true);
  });

  it("opens a category rule with its category", () => {
    const form = formFromDeepLink(
      new URLSearchParams({
        new: "category",
        description: "COMERCIO",
        categoryId: CATEGORY_ID.toUpperCase(),
      })
    );
    expect(conditions(form)).toEqual([
      { field: "description", op: "contains", value: "COMERCIO" },
    ]);
    expect(form?.actions.set_category).toEqual({ on: true, value: CATEGORY_ID });
  });

  it("cuts a description past the limit and matches its start", () => {
    const long = "X".repeat(600);
    const form = formFromDeepLink(new URLSearchParams({ new: "alias", description: long }));
    expect(conditions(form)).toEqual([
      { field: "description", op: "starts_with", value: "X".repeat(500) },
    ]);
  });

  it("ignores a bad category id or preset", () => {
    expect(
      formFromDeepLink(new URLSearchParams({ new: "category", categoryId: "nope" }))?.actions
        .set_category.value
    ).toBe("");
    expect(formFromDeepLink(new URLSearchParams({ new: "other" }))).toBeNull();
    expect(formFromDeepLink(new URLSearchParams())).toBeNull();
  });

  it("maps the retired /aliases query", () => {
    expect(aliasesRedirectPath({})).toBe("/automations");
    expect(
      aliasesRedirectPath({ matchDescription: "COMPRA WEB 1234", matchType: "exact" })
    ).toBe("/automations?new=alias&description=COMPRA+WEB+1234");
    expect(
      aliasesRedirectPath({ matchDescription: ["A&B", "C"], matchType: "substring" })
    ).toBe("/automations?new=alias&description=A%26B&op=contains");
    expect(
      aliasesRedirectPath({ matchDescription: "COMERCIO", matchType: "contains" })
    ).toBe("/automations?new=alias&description=COMERCIO&op=contains");
  });
});

describe("issueMessage", () => {
  it.each([
    ["conditions[0].to", "Too big: expected number to be <=31", "Debe ser como máximo 31"],
    ["conditions[0].from", "Too small: expected number to be >=1", "Debe ser al menos 1"],
    ["name", "Too big: expected string to have <=200 characters", "Máximo 200 caracteres"],
    ["conditions[0].from", "Must be on or after 1000-01-01", "La fecha debe ser desde el año 1000"],
    ["actions.set_category", "Expected a uuid", "Elige una categoría"],
    [
      "conditions[0].values[0]",
      "Expected a 4-digit merchant category code or a rubro group",
      "Elige un rubro de la lista o un código MCC de 4 dígitos",
    ],
    ["conditions[0].values[1]", "El grupo de rubros no existe", "El grupo de rubros no existe"],
    // A server-side refusal keeps its own Spanish message.
    ["actions.set_category", "La categoría no existe", "La categoría no existe"],
  ])("reads %s %j in Spanish", (path, message, expected) => {
    expect(issueMessage(path, message)).toBe(expected);
  });
});

describe("parseNumberText", () => {
  it.each<[string, number]>([
    ["1000000", 1000000],
    ["1.000.000", 1000000],
    ["-999.999", -999999],
    ["-2.500.000", -2500000],
    ["1.234,56", 1234.56],
    ["1234,56", 1234.56],
    ["1234.56", 1234.56],
    ["1.000", 1000],
    ["0.125", 0.125],
    [" -1 ", -1],
  ])("reads %j as %d", (text, n) => {
    expect(parseNumberText(text)).toBe(n);
  });

  it("is absent when blank and raw when unreadable", () => {
    expect(parseNumberText("  ")).toBeUndefined();
    expect(parseNumberText("1,000,000")).toBe("1,000,000");
    expect(parseNumberText("1.00.0")).toBe("1.00.0");
    expect(parseNumberText("abc")).toBe("abc");
  });

  it("keeps a fraction raw where an integer is due", () => {
    expect(parseNumberText("1.5", { integer: true })).toBe("1.5");
    expect(parseNumberText("1.000", { integer: true })).toBe(1000);
  });

  it("feeds the amount bounds and the priority", () => {
    const form = presetForm("custom", { description: "COMERCIO" });
    form.actions.set_note = { on: true, value: "Nota" };
    form.priority = "1.000";
    form.conditions.push(
      conditionRow({ field: "amount", min: "-2.500.000", max: "-999.999", currency: "CLP", abs: false })
    );
    const built = buildAutomationBody(form);
    expect(built.ok && built.body.priority).toBe(1000);
    expect(built.ok && built.body.conditions[1]).toEqual({
      field: "amount",
      min: -2500000,
      max: -999999,
      currency: "CLP",
    });
  });
});

describe("stored presets", () => {
  it("keeps an automation stored without a preset at null", () => {
    const form = formFromAutomation(automation({ preset: null }));
    expect(form.preset).toBeNull();
    const built = buildAutomationBody(form);
    expect(built.ok && built.body.preset).toBeNull();
    expect(inferPreset(null, { matchMode: "all", conditions: [], actions: {} })).toBeNull();
  });
});

describe("issueMessage", () => {
  it("passes Spanish refusals through and hides unmapped English", () => {
    expect(issueMessage("actions.set_category", "La categoría no existe")).toBe(
      "La categoría no existe"
    );
    expect(issueMessage("conditions[0].values[0]", "El producto no existe")).toBe(
      "El producto no existe"
    );
    expect(issueMessage("conditions[0].op", "Invalid option: expected one of")).toBe(
      "Valor inválido"
    );
  });
});

describe("set_location", () => {
  it("round-trips its parts and leaves blank ones out", () => {
    const form = presetForm("custom", { description: "CAFE" });
    form.actions.set_location = {
      on: true,
      name: " ",
      city: "Santiago",
      country: "Chile",
      latitude: null,
      longitude: null,
    };
    const built = buildAutomationBody(form);
    expect(built.ok && built.body).toMatchObject({
      actions: { set_location: { city: "Santiago", country: "Chile" } },
      name: 'Descripción contiene "CAFE" → Ubicación "Santiago, Chile"',
    });
    const back = formFromAutomation(
      automation({ actions: { set_location: { name: "Cafe de prueba" } } })
    );
    expect(back.actions.set_location).toEqual({
      on: true,
      name: "Cafe de prueba",
      city: "",
      country: "",
      latitude: null,
      longitude: null,
    });
  });

  it("sends a pin with or without text, and reads it back", () => {
    const form = presetForm("custom", { description: "CAFE" });
    form.actions.set_location = {
      on: true,
      name: "",
      city: "",
      country: "",
      latitude: -33,
      longitude: -70,
    };
    const built = buildAutomationBody(form);
    expect(built.ok && built.body).toMatchObject({
      actions: { set_location: { latitude: -33, longitude: -70 } },
      name: 'Descripción contiene "CAFE" → Ubicación -33.000000, -70.000000',
    });
    form.actions.set_location.name = "Tienda de ejemplo";
    const withText = buildAutomationBody(form);
    expect(withText.ok && withText.body.name).toBe(
      'Descripción contiene "CAFE" → Ubicación "Tienda de ejemplo" con pin'
    );
    const back = formFromAutomation(
      automation({
        actions: { set_location: { city: "Ciudad de ejemplo", latitude: -33, longitude: -70 } },
      })
    );
    expect(back.actions.set_location).toMatchObject({ latitude: -33, longitude: -70 });
  });

  it("asks for at least one part, in Spanish", () => {
    const form = presetForm("custom", { description: "CAFE" });
    form.actions.set_location = {
      on: true,
      name: "",
      city: "",
      country: "",
      latitude: null,
      longitude: null,
    };
    const built = buildAutomationBody(form);
    expect(built.ok ? [] : issuesAt(built.issues, "actions.set_location")).toEqual([
      {
        path: "actions.set_location",
        message: "Indica un lugar, una ciudad, un país o un punto en el mapa",
      },
    ]);
  });

  it("prefills a deep link's priority", () => {
    expect(
      formFromDeepLink(new URLSearchParams({ new: "alias", description: "X" }), { priority: 18 })
        ?.priority
    ).toBe("18");
    expect(presetForm("custom").priority).toBe("0");
  });
});

describe("near location conditions", () => {
  it("starts with the default radius and keeps both kinds' inputs", () => {
    const draft = emptyConditionDraft("location");
    expect(draft).toMatchObject({ kind: "text", op: "exact", radius: "500", latitude: null });
    const back = conditionToDraft({
      field: "location",
      op: "near",
      latitude: -33,
      longitude: -70,
      radius_m: 250,
      label: "Tienda de ejemplo",
    });
    expect(back).toMatchObject({ kind: "near", radius: "250", label: "Tienda de ejemplo" });
  });

  it("keeps the text op across a switch to near and back", () => {
    const text = conditionToDraft({
      field: "location",
      subfield: "city",
      op: "contains",
      value: "Ciudad de ejemplo",
    });
    if (text.field !== "location") throw new Error("expected a location draft");
    const near = { ...text, kind: "near" as const, latitude: -33, longitude: -70 };
    expect(draftToConditionInput(near)).toMatchObject({ op: "near", radius_m: 500 });
    expect(draftToConditionInput({ ...near, kind: "text" })).toEqual({
      field: "location",
      subfield: "city",
      op: "contains",
      value: "Ciudad de ejemplo",
    });
  });

  it("names a missing point and a bad radius in Spanish", () => {
    const form = presetForm("custom");
    form.conditions = [
      conditionRow({
        field: "location",
        kind: "near",
        op: "exact",
        subfield: "country",
        value: "",
        latitude: null,
        longitude: null,
        radius: "12,5",
        label: "",
      }),
    ];
    form.actions.set_note = { on: true, value: "x" };
    const parsed = parseFormDefinition(form);
    expect(parsed.ok ? [] : issuesAt(parsed.issues, "conditions[0]")).toEqual([
      { path: "conditions[0].latitude", message: "Elige un punto en el mapa" },
      { path: "conditions[0].longitude", message: "Elige un punto en el mapa" },
      { path: "conditions[0].radius_m", message: "Indica el radio en metros (número entero)" },
    ]);
  });

  it("bounds the radius", () => {
    const form = presetForm("custom");
    form.conditions = [
      conditionRow({
        ...(emptyConditionDraft("location") as Extract<ConditionDraft, { field: "location" }>),
        kind: "near",
        latitude: -33,
        longitude: -70,
        radius: "49",
      }),
    ];
    form.actions.set_note = { on: true, value: "x" };
    const parsed = parseFormDefinition(form);
    expect(parsed.ok ? [] : parsed.issues).toEqual([
      { path: "conditions[0].radius_m", message: "Debe ser al menos 50" },
    ]);
  });
});

describe("replaceConditionDraft", () => {
  it("replaces one row by key on the rows it is given, keeping the others' edits", () => {
    const first = conditionRow(emptyConditionDraft("location"));
    const second = conditionRow({ field: "description", op: "contains", value: "A" });
    // A late lookup for `first` lands after `second` was edited and a row added.
    const latest = [
      first,
      { ...second, draft: { field: "description", op: "contains", value: "B" } as const },
      conditionRow(emptyConditionDraft("direction")),
    ];
    const lookedUp = { ...(first.draft as Extract<ConditionDraft, { field: "location" }>), value: "Chile" };
    const next = replaceConditionDraft(latest, first.key, lookedUp);
    expect(next.map((r) => r.key)).toEqual(latest.map((r) => r.key));
    expect(next[0].draft).toBe(lookedUp);
    expect(next[1]).toBe(latest[1]);
    expect(next[2]).toBe(latest[2]);
  });
});

describe("set_merchant_category", () => {
  it("round-trips the picked rubro and names it by its label", () => {
    const form = presetForm("custom", { description: "CAFE" });
    form.actions.set_merchant_category = { on: true, value: "5812" };

    const built = buildAutomationBody(form, { merchantCategoryLabel: () => "Restaurantes" });
    const back = formFromAutomation(automation({ actions: { set_merchant_category: "5812" } }));

    expect(built.ok && built.body).toMatchObject({
      actions: { set_merchant_category: "5812" },
      name: 'Descripción contiene "CAFE" → Rubro Restaurantes',
    });
    expect(back.actions.set_merchant_category).toEqual({ on: true, value: "5812" });
  });

  it("asks for a rubro when none is picked, in Spanish", () => {
    const form = presetForm("custom", { description: "CAFE" });
    form.actions.set_merchant_category = { on: true, value: "" };

    const built = buildAutomationBody(form);

    expect(built.ok ? [] : issuesAt(built.issues, "actions.set_merchant_category")).toEqual([
      { path: "actions.set_merchant_category", message: "Elige un rubro" },
    ]);
  });

  it("passes the server's unknown rubro refusal through", () => {
    const message = issueMessage("actions.set_merchant_category", "El rubro no existe");

    expect(message).toBe("El rubro no existe");
  });
});
