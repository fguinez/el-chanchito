import { describe, expect, it } from "vitest";
import {
  buildFxRateSeries,
  withMarketRates,
  type FxTransactionInput,
} from "../fx-history";

// Synthetic figures only.
function purchase(
  id: string,
  date: string,
  amount: number,
  original: number | null,
  currency: string | null
): FxTransactionInput {
  return {
    id,
    description: `Comercio ${id}`,
    amount,
    transactionDate: date,
    originalAmount: original,
    originalCurrency: currency,
  };
}

const EUR_ON_USD = [
  purchase("a", "2026-01-01", -11, -10, "EUR"),
  purchase("b", "2026-01-01", -22, -20, "EUR"),
  purchase("c", "2026-01-02", -12, -10, "EUR"),
  purchase("d", "2026-01-03", -10, -10, "EUR"),
  purchase("e", "2026-01-03", -33, -30, "EUR"),
];

describe("buildFxRateSeries", () => {
  it("charts a currency with enough purchases over enough days", () => {
    const [series] = buildFxRateSeries(EUR_ON_USD, "USD");

    expect(series.base).toBe("EUR");
    expect(series.quote).toBe("USD");
    expect(series.points.map((p) => p.date)).toEqual([
      "2026-01-01",
      "2026-01-02",
      "2026-01-03",
    ]);
    expect(series.purchaseCount).toBe(5);
    expect(series.average).toBeCloseTo(88 / 80);
  });

  it("summarizes a day with several purchases", () => {
    const [series] = buildFxRateSeries(EUR_ON_USD, "USD");
    const day = series.points[2];

    expect(day.rate).toBeCloseTo(43 / 40);
    expect(day).toMatchObject({ min: 1, max: 1.1, range: [1, 1.1] });
    expect(day.median).toBeCloseTo(1.05);
    expect(day.purchases.map((p) => p.id)).toEqual(["e", "d"]);
  });

  it("skips a currency below the purchase or day thresholds", () => {
    const sameDay = EUR_ON_USD.map((t) => ({ ...t, transactionDate: "2026-01-01" }));

    expect(buildFxRateSeries(EUR_ON_USD.slice(0, 4), "USD")).toEqual([]);
    expect(buildFxRateSeries(sameDay, "USD")).toEqual([]);
  });

  it("leaves out refunds, same-currency rows and rows without a pair", () => {
    const noise = [
      purchase("r", "2026-01-04", 11, 10, "EUR"),
      purchase("s", "2026-01-04", -5, -5, "USD"),
      purchase("n", "2026-01-04", -5, null, null),
      purchase("z", "2026-01-04", -5, 0, "EUR"),
    ];

    const [series] = buildFxRateSeries([...EUR_ON_USD, ...noise], "USD");

    expect(series.purchaseCount).toBe(5);
  });

  it("quotes the stronger currency as the base", () => {
    const usdOnClp = EUR_ON_USD.map((t) => ({
      ...t,
      amount: t.amount * 1000,
      originalCurrency: "USD",
    }));
    const jpyOnUsd = EUR_ON_USD.map((t) => ({
      ...t,
      originalAmount: Number(t.amount) * 150,
      originalCurrency: "JPY",
    }));

    expect(buildFxRateSeries(usdOnClp, "CLP")[0]).toMatchObject({ base: "USD", quote: "CLP" });
    expect(buildFxRateSeries(jpyOnUsd, "USD")[0]).toMatchObject({ base: "USD", quote: "JPY" });
  });
});

describe("withMarketRates", () => {
  it("takes the latest market rate on or before each day, within the lookback", () => {
    const [series] = buildFxRateSeries(EUR_ON_USD, "USD");
    const market = [
      { date: "2025-12-20", rate: 1.5 },
      { date: "2026-01-02", rate: 1.05 },
    ];

    const points = withMarketRates(series.points, market);

    expect(points.map((p) => p.market)).toEqual([null, 1.05, 1.05]);
  });
});

describe("withMarketRates across a DST change", () => {
  it("keeps a rate exactly the lookback in calendar days back over a 25-hour day", () => {
    // vitest runs in America/Santiago, where the April 2026 change makes this
    // window 4 days plus 1 hour.
    const point = { t: new Date(2026, 3, 7).getTime(), date: "2026-04-07" };
    expect(point.t - new Date(2026, 3, 3).getTime()).toBe(4 * 86_400_000 + 3_600_000);

    const [day] = withMarketRates([point], [{ date: "2026-04-03", rate: 1000 }]);

    expect(day.market).toBe(1000);
  });

  it("drops a rate one calendar day past the lookback", () => {
    const point = { t: new Date(2026, 0, 6).getTime(), date: "2026-01-06" };

    const [day] = withMarketRates([point], [{ date: "2026-01-01", rate: 1000 }]);

    expect(day.market).toBeNull();
  });
});
