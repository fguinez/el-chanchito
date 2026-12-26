import { describe, expect, it } from "vitest";
import {
  groupSpend,
  isNetOfRefunds,
  spendBreakdown,
  summarizeSpend,
  type SpendCategoryInfo,
  type SpendRow,
} from "@/lib/category-spend";

// How a net total goes back to its gross expenses. Every name and amount is
// synthetic, chosen so each figure can be added up by hand.

const info = new Map<string, SpendCategoryInfo>([
  ["food", { id: "food", name: "Comida", color: "#ff0000" }],
  ["fun", { id: "fun", name: "Ocio", color: "#00ff00" }],
  ["salary", { id: "salary", name: "Sueldo", color: "#0000ff" }],
]);

const row = (key: string | null, amount: number, month = "2026-01", converted = false): SpendRow => ({
  key,
  amount,
  month,
  productId: "product",
  institutionSlug: "banco-uno",
  converted,
});

const rows = [
  row("food", -100_000),
  row("food", 30_000),
  row("food", -10_000, "2026-01", true),
  // Refunded a month later.
  row("food", 20_000, "2026-02"),
  // More back than spent.
  row("fun", -40_000),
  row("fun", 50_000),
  row("salary", 900_000),
  row(null, -60_000),
  row(null, 5_000),
];
const byMonth = groupSpend(rows, info, "month", { from: "2026-01-01", to: "2026-02-28" });

describe("spendBreakdown", () => {
  it("takes a total back to its gross expenses, hidden categories included", () => {
    const summary = summarizeSpend(rows, info);
    const breakdown = spendBreakdown([summary]);

    expect(breakdown).toMatchObject({
      expenses: summary.expenses,
      refunds: 90_000,
      total: summary.total,
      carried: 0,
      unassignedIncome: 5_000,
      convertedExpenses: 10_000,
    });
    expect([summary.expenses, summary.total]).toEqual([210_000, 120_000]);
    expect(breakdown.entries.map((e) => [e.name, e.expenses, e.refunds, e.total])).toEqual([
      ["Comida", 110_000, 50_000, 60_000],
      ["Ocio", 40_000, 40_000, 0],
      ["Sin categoría", 60_000, 0, 60_000],
    ]);
  });

  it("nets each month on its own and tells the refunds that leaves out", () => {
    const breakdown = spendBreakdown(byMonth);

    expect(breakdown).toMatchObject({
      expenses: 210_000,
      refunds: 70_000,
      total: byMonth[0].total + byMonth[1].total,
      carried: 20_000,
    });
    const whole = summarizeSpend(rows, info).total;
    expect(breakdown.total - breakdown.carried).toBe(whole);
  });

  it("sees the refunds of a currency with small amounts", () => {
    const summary = summarizeSpend([row("food", -0.01), row("food", 0.004)], info);

    expect(isNetOfRefunds(summary)).toBe(true);
  });

  it("has nothing to explain without refunds, float noise aside", () => {
    const cents = [row("food", -0.1), row("fun", -0.2), row("salary", -0.3)];
    const summary = summarizeSpend(cents, info);

    expect(summary.expenses).toBeGreaterThan(summary.total);
    expect(isNetOfRefunds(summary)).toBe(false);
    expect(spendBreakdown([summary]).refunds).toBeCloseTo(0);
  });
});
