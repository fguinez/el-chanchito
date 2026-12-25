import { describe, expect, it } from "vitest";
import { rubroFilterText } from "@/lib/rubro-filter";
import type { MerchantCategoryCatalog } from "@/lib/merchant-category";

// A synthetic slice of the fixed rubro taxonomy (V055, V058).
const CATALOG: MerchantCategoryCatalog = {
  groups: [
    { slug: "restaurantes", name: "Restaurantes y delivery", color: "#f97316", icon: null, sortOrder: 2 },
  ],
  codes: [{ code: "5812", label: "Restaurantes", groupSlug: "restaurantes" }],
};

describe("rubroFilterText", () => {
  it.each([
    [["restaurantes"], "Restaurantes y delivery"],
    [["5812"], "Restaurantes (MCC 5812)"],
    [["3001"], "MCC 3001"],
    [["none"], "Sin rubro"],
    [["restaurantes", "none"], "2 seleccionados"],
  ])("names %j as %s", (values, text) => {
    expect(rubroFilterText(values, CATALOG)).toBe(text);
  });

  it("falls back to the slug without a catalog", () => {
    expect(rubroFilterText(["restaurantes"], null)).toBe("restaurantes");
  });
});
