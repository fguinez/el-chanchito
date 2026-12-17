import { describe, expect, it } from "vitest";
import { merchantCategoryGroupOf } from "@/lib/merchant-category";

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
