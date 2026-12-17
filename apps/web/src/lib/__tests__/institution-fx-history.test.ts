import { describe, expect, it } from "vitest";
import {
  buildInstitutionFxDays,
  daysInWindow,
  institutionFxSummaryText,
  showsInstitutionFxHistory,
  spreadLabel,
  summarizeInstitutionFx,
  toExchangeRateHistory,
  type ExchangeRateHistory,
  type InstitutionFxSummary,
} from "../institution-fx-history";

// Synthetic rates only.
function history(dates: string[]): ExchangeRateHistory {
  return {
    scope: "product",
    base: "USD",
    quote: "CLP",
    source: "Fuente de prueba",
    points: dates.map((date) => ({ date, rate: 1000 })),
  };
}

describe("toExchangeRateHistory", () => {
  it("turns newest-first rows into points oldest first with the latest source", () => {
    const result = toExchangeRateHistory(
      [
        { observedOn: "2026-01-03", rate: "1001.50000000", source: "Nueva" },
        { observedOn: "2026-01-01", rate: "999.99000000", source: "Antigua" },
      ],
      "institution",
      "USD",
      "CLP"
    );

    expect(result).toEqual({
      scope: "institution",
      base: "USD",
      quote: "CLP",
      source: "Nueva",
      points: [
        { date: "2026-01-01", rate: 999.99 },
        { date: "2026-01-03", rate: 1001.5 },
      ],
    });
  });

  it("is null without rows", () => {
    expect(toExchangeRateHistory([], "product", "USD", "CLP")).toBeNull();
  });
});

describe("showsInstitutionFxHistory", () => {
  it("needs three distinct days", () => {
    expect(showsInstitutionFxHistory(null)).toBe(false);
    expect(showsInstitutionFxHistory(history(["2026-01-01", "2026-01-02"]))).toBe(false);
    expect(
      showsInstitutionFxHistory(history(["2026-01-01", "2026-01-02", "2026-01-02"]))
    ).toBe(false);
    expect(
      showsInstitutionFxHistory(history(["2026-01-01", "2026-01-02", "2026-01-05"]))
    ).toBe(true);
  });
});

describe("buildInstitutionFxDays", () => {
  it("joins the latest market rate within the lookback and computes the spread", () => {
    const days = buildInstitutionFxDays(
      [
        { date: "2026-01-01", rate: 1010 },
        { date: "2026-01-03", rate: 990 },
        { date: "2026-01-20", rate: 1000 },
      ],
      [
        { date: "2026-01-01", rate: 1000 },
        { date: "2026-01-02", rate: 1000 },
      ]
    );

    expect(days.map((d) => d.market)).toEqual([1000, 1000, null]);
    expect(days[0].spread).toBeCloseTo(0.01);
    expect(days[1].spread).toBeCloseTo(-0.01);
    expect(days[2].spread).toBeNull();
  });
});

describe("summarizeInstitutionFx", () => {
  it("averages the spread over days with a market rate and measures the change", () => {
    const days = buildInstitutionFxDays(
      [
        { date: "2026-01-01", rate: 1000 },
        { date: "2026-01-02", rate: 1020 },
        { date: "2026-01-20", rate: 1010 },
      ],
      [
        { date: "2026-01-01", rate: 1000 },
        { date: "2026-01-02", rate: 1000 },
      ]
    );

    const summary = summarizeInstitutionFx(days);

    expect(summary.spanDays).toBe(19);
    expect(summary.firstRate).toBe(1000);
    expect(summary.lastRate).toBe(1010);
    expect(summary.change).toBe(10);
    expect(summary.changeRatio).toBeCloseTo(0.01);
    expect(summary.averageSpread).toBeCloseTo(0.01);
    expect(summary.minSpread).toBeCloseTo(0);
    expect(summary.maxSpread).toBeCloseTo(0.02);
  });

  it("leaves the spread figures null without any market rate", () => {
    const days = buildInstitutionFxDays(
      [
        { date: "2026-01-01", rate: 999.99 },
        { date: "2026-01-02", rate: 1001.5 },
      ],
      []
    );

    const summary = summarizeInstitutionFx(days);

    expect(summary.change).toBeCloseTo(1.51);
    expect(summary.averageSpread).toBeNull();
    expect(summary.minSpread).toBeNull();
    expect(summary.maxSpread).toBeNull();
  });
});

describe("daysInWindow", () => {
  it("keeps the days inside the window, all of them without one", () => {
    const days = buildInstitutionFxDays(
      [
        { date: "2026-01-01", rate: 999.99 },
        { date: "2026-01-05", rate: 1000 },
        { date: "2026-01-09", rate: 1001.5 },
      ],
      []
    );
    const window: [number, number] = [
      new Date(2026, 0, 2).getTime(),
      new Date(2026, 0, 9).getTime() - 1,
    ];

    expect(daysInWindow(days, window).map((d) => d.date)).toEqual(["2026-01-05"]);
    expect(daysInWindow(days, null)).toHaveLength(3);
  });
});

describe("spreadLabel", () => {
  it("says above, below or equal to the market", () => {
    expect(spreadLabel(0.012)).toBe("1,2% sobre mercado");
    expect(spreadLabel(-0.005)).toBe("0,5% bajo mercado");
    expect(spreadLabel(0.000001)).toBe("igual al mercado");
    expect(spreadLabel(0)).toBe("igual al mercado");
  });
});

describe("institutionFxSummaryText", () => {
  const base: InstitutionFxSummary = {
    spanDays: 40,
    firstRate: 1000,
    lastRate: 1015,
    change: 15,
    changeRatio: 0.015,
    averageSpread: 0.018,
    minSpread: 0.009,
    maxSpread: 0.026,
  };

  it("gives the spread average and range plus the variation", () => {
    expect(institutionFxSummaryText(base)).toBe(
      "Promedio 1,8% sobre mercado · rango +0,9% a +2,6% · variación +1,5% en 40 días"
    );
  });

  it("gives only the variation without a market rate", () => {
    const summary = { ...base, averageSpread: null, minSpread: null, maxSpread: null };

    expect(institutionFxSummaryText(summary)).toBe("Variación +1,5% en 40 días");
  });

  it("uses the singular for a one-day span and signs a fall", () => {
    const summary = {
      ...base,
      spanDays: 1,
      changeRatio: -0.005,
      averageSpread: null,
      minSpread: null,
      maxSpread: null,
    };

    expect(institutionFxSummaryText(summary)).toBe("Variación -0,5% en 1 día");
  });
});
