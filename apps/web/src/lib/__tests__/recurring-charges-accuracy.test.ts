import { describe, expect, it } from "vitest";
import { detectRecurringCharges } from "@/lib/recurring-charges";
import { buildHistories, TODAY } from "./recurring-charges-set";

// Precision and recall over a seeded set of invented histories, written without
// seeing the detector's rules (but for payday_shopping). RECURRING_REPORT=1 prints the figures per kind and
// RECURRING_SEED draws another set; the limits below are for the default one, and some draws fall short of them.

const SEED = Number(process.env.RECURRING_SEED ?? 20260618);
const PER_KIND = 20;
const COVERAGE = new Map(
  ["card", "card2"].map((id) => [id, { scraped: [{ from: "2025-01-01", to: TODAY }], entered: [] }])
);

function measure(seed: number) {
  const byKind = new Map<string, { truth: number; found: number; wrong: number }>();
  const missing = { truth: 0, found: 0, wrong: 0 };
  const histories = buildHistories(seed, PER_KIND);
  for (const history of histories) {
    const score = byKind.get(history.kind) ?? { truth: 0, found: 0, wrong: 0 };
    byKind.set(history.kind, score);
    const detected = detectRecurringCharges(history.rows, { today: TODAY, coverage: COVERAGE });
    const pending = [...history.expected];
    score.truth += pending.length;
    if (history.missing) missing.truth += 1;
    for (const charge of detected) {
      // Right when at least 80% of its charges come from one true series (a
      // month billed twice has two defensible picks).
      const match = pending.findIndex(
        (ids) =>
          charge.occurrences.filter((o) => ids.includes(o.id)).length >=
          0.8 * charge.occurrences.length
      );
      if (match >= 0) {
        pending.splice(match, 1);
        score.found += 1;
      } else score.wrong += 1;
      if (charge.status === "missing") missing[history.missing ? "found" : "wrong"] += 1;
    }
  }
  const sum = (field: "truth" | "found" | "wrong", kinds = [...byKind.values()]) =>
    kinds.reduce((total, k) => total + k[field], 0);
  const [truth, found, wrong] = [sum("truth"), sum("found"), sum("wrong")];
  return {
    histories: histories.length,
    byKind,
    missing,
    truth,
    found,
    wrong,
    precision: found / (found + wrong),
    recall: found / truth,
  };
}

describe("detector accuracy on invented histories", () => {
  const result = measure(SEED);
  if (process.env.RECURRING_REPORT) {
    const { byKind, ...totals } = result;
    console.log(totals);
    console.table(Object.fromEntries(byKind));
  }

  it("measures at least 300 histories", () => {
    expect(result.histories).toBeGreaterThanOrEqual(300);
  });

  it("is hardly ever wrong beyond instalments that nothing marks as such", () => {
    const unmarked = result.byKind.get("unmarked_instalments")!.wrong;

    expect(result.wrong - unmarked).toBeLessThanOrEqual(2);
  });

  it("keeps precision ahead of recall", () => {
    expect(result.precision).toBeGreaterThan(0.97);
    expect(result.recall).toBeGreaterThan(0.85);
  });

  it("hardly ever claims a missing charge that did arrive", () => {
    expect(result.missing.wrong).toBeLessThanOrEqual(2);
    expect(result.missing.found / result.missing.truth).toBeGreaterThan(0.8);
  });
});
