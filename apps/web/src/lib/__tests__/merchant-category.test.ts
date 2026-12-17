import { describe, expect, it } from "vitest";
import {
  groupMerchantCategories,
  merchantCategoryCodeSchema,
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
