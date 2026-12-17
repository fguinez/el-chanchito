import { describe, expect, it } from "vitest";
import {
  groupMerchantCategories,
  merchantCategoryCodeSchema,
  merchantCategoryGroupOf,
  rubroSplitNote,
  type MerchantCategoryCatalog,
} from "@/lib/merchant-category";

// A synthetic slice of the fixed rubro taxonomy (V055, V058).
const CATALOG: MerchantCategoryCatalog = {
  groups: [
    { slug: "supermercados", name: "Supermercados", color: "#16a34a", icon: null, sortOrder: 1 },
    { slug: "restaurantes", name: "Restaurantes y delivery", color: "#f97316", icon: null, sortOrder: 2 },
    { slug: "viajes", name: "Viajes y turismo", color: "#06b6d4", icon: null, sortOrder: 3 },
  ],
  codes: [
    { code: "5411", label: "Supermercados", groupSlug: "supermercados" },
    { code: "5812", label: "Restaurantes", groupSlug: "restaurantes" },
    { code: "5814", label: "Comida rápida", groupSlug: "restaurantes" },
  ],
};

describe("groupMerchantCategories", () => {
  it("lists codes under their groups in group order, by label, skipping empty groups", () => {
    const grouped = groupMerchantCategories(CATALOG);

    expect(grouped.map((g) => [g.group.slug, g.codes.map((c) => c.code)])).toEqual([
      ["supermercados", ["5411"]],
      ["restaurantes", ["5814", "5812"]],
    ]);
  });
});

describe("merchantCategoryCodeSchema", () => {
  it.each([
    [" 5812 ", true],
    ["581", false],
    ["58a2", false],
    ["", false],
  ])("reads %j as valid: %s", (value, valid) => {
    const result = merchantCategoryCodeSchema.safeParse(value);

    expect(result.success).toBe(valid);
  });
});

// Mirrors merchant_category_group() (V058); the listed codes are a synthetic subset.
const LISTED = new Map([
  ["5812", "restaurantes"],
  ["3005", "supermercados"],
]);

describe("merchantCategoryGroupOf", () => {
  it.each<[string, string | null]>([
    ["5812", "restaurantes"],
    ["3005", "supermercados"],
    ["3000", "viajes"],
    ["3456", "viajes"],
    ["3999", "viajes"],
    ["2999", "otros"],
    ["4000", "otros"],
    ["0001", "otros"],
    ["345", null],
    ["34a6", null],
    ["34567", null],
  ])("%s belongs to %s", (code, group) => {
    expect(merchantCategoryGroupOf(code, LISTED)).toBe(group);
  });
});

describe("rubroSplitNote", () => {
  it("warns that the 3000-3999 brand codes stop matching when Viajes is split", () => {
    expect(rubroSplitNote("viajes", "Viajes y turismo")).toBe(
      "Viajes y turismo ya no es el grupo completo: no incluirá códigos nuevos ni los MCC 3000-3999 de aerolíneas, arriendo de autos y hoteles."
    );
  });

  it("warns that unlisted codes stop matching when Otros is split", () => {
    expect(rubroSplitNote("otros", "Otros")).toBe(
      "Otros ya no es el grupo completo: no incluirá códigos nuevos ni los códigos que no están en la lista."
    );
  });

  it("only mentions new codes for any other group", () => {
    expect(rubroSplitNote("restaurantes", "Restaurantes y delivery")).toBe(
      "Restaurantes y delivery ya no es el grupo completo: no incluirá códigos nuevos."
    );
  });
});
