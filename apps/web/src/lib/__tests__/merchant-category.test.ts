import { describe, expect, it } from "vitest";
import { merchantCategoryGroupOf, rubroSplitNote } from "@/lib/merchant-category";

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
