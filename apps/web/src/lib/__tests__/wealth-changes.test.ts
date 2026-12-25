import type { ProductKind, ProductMetrics } from "@chanchito/product-model";
import { describe, expect, it } from "vitest";
import {
  describeChange,
  groupChanges,
  monthsBefore,
  periodPresets,
  sumChanges,
} from "@/components/wealth/wealth-changes";
import type { RateBook } from "@/lib/rates";
import {
  BACKFILL_SOURCE,
  buildWealthSeries,
  type LegacyWealthRow,
  type WealthSnapshotRow,
} from "@/lib/wealth";
import {
  apportion,
  buildWealthChanges,
  netContributions,
  type WealthChangeRow,
  type WealthChanges,
  type WealthProduct,
} from "@/lib/wealth-changes";

// Invented products and figures only. Timestamps use local-time constructors:
// days are local and the suite runs in America/Santiago (vitest.config.ts).

const book: RateBook = { provider: { CLP: 1, USD: 1000 }, overrides: [] };

/** `day` counts from 1 January 2026. */
const at = (day: number, hour = 10) => new Date(2026, 0, day, hour);

function observation(
  productId: string,
  asOf: Date,
  metrics: ProductMetrics | Record<string, never>,
  balance: number,
  extra: Partial<WealthSnapshotRow> = {}
): WealthSnapshotRow {
  return {
    productId,
    balance: balance.toFixed(8),
    metrics,
    asOf,
    source: "scraper",
    kind: "kind" in metrics ? metrics.kind : "checking",
    currency: "CLP",
    slug: "demo",
    ...extra,
  };
}

const checking = (asOf: Date, balance: number, id = "checking") =>
  observation(id, asOf, { kind: "checking", balance }, balance);

const card = (asOf: Date, owed: number | null) =>
  observation(
    "card",
    asOf,
    { kind: "credit_card", available: 1000000, ...(owed !== null && { owed }) },
    1000000
  );

const fund = (asOf: Date, nav: number, deposited?: number, profit?: number) =>
  observation("fund", asOf, { kind: "investment", nav, deposited, profit }, nav);

/** A fund whose reported profit is value minus contributions. */
const soundFund = (asOf: Date, nav: number, deposited: number) =>
  fund(asOf, nav, deposited, nav - deposited);

const stock = (asOf: Date, nav: number, deposited: number, units: number) =>
  observation(
    "stock",
    asOf,
    { kind: "stock", nav, deposited, profit: nav - deposited, units },
    nav,
    { currency: "USD" }
  );

function product(id: string, extra: Partial<WealthProduct> = {}): WealthProduct {
  return {
    id,
    name: id,
    slug: id,
    institutionName: "Banco Demo",
    institutionSlug: "demo",
    isActive: true,
    balanceAsOf: null,
    ...extra,
  };
}

function changesOf(
  snapshots: WealthSnapshotRow[],
  {
    from = "2026-01-01",
    to = "2026-01-31",
    products = [],
    rates = book,
  }: {
    from?: string;
    to?: string;
    products?: WealthProduct[];
    rates?: RateBook;
  } = {}
): WealthChanges {
  const result = buildWealthChanges([], snapshots, products, rates, { from, to });
  if (!result.ok) throw new Error(result.refusal.reason);
  return result.changes;
}

const rowOf = (changes: WealthChanges, id: string): WealthChangeRow =>
  changes.rows.find((row) => row.productId === id)!;

const textOf = (row: WealthChangeRow) => describeChange(row).join(" ");

describe("what each product did to net worth", () => {
  it("raises it when a debt is paid and lowers it when one grows", () => {
    const paid = changesOf([card(at(1), 999999), card(at(20), 0)]);
    const grown = changesOf([card(at(1), 0), card(at(20), 999999)]);

    expect(paid.change).toBe(999999);
    expect(rowOf(paid, "card")).toMatchObject({
      status: "changed",
      change: 999999,
      from: 999999,
      to: 0,
    });
    expect(groupChanges(paid.rows, paid.from.date).raised).toHaveLength(1);
    expect(rowOf(grown, "card").change).toBe(-999999);
    expect(groupChanges(grown.rows, grown.from.date).lowered).toHaveLength(1);
  });

  it("cancels out when the debt is paid from another product", () => {
    const changes = changesOf([
      checking(at(1), 2500000),
      card(at(1), 1000000),
      checking(at(20), 1500000),
      card(at(20), 0),
    ]);

    expect(changes.change).toBe(0);
    expect(changes.rows.map((row) => row.change).sort()).toEqual([
      -1000000, 1000000,
    ]);
  });

  it("ranks by size, whatever the sign", () => {
    const changes = changesOf([
      checking(at(1), 1000, "a"),
      checking(at(1), 9000, "b"),
      checking(at(1), 5000, "c"),
      checking(at(9), 1100, "a"),
      checking(at(9), 2000, "b"),
      checking(at(9), 8000, "c"),
    ]);

    expect(changes.rows.map((row) => [row.productId, row.change])).toEqual([
      ["b", -7000],
      ["c", 3000],
      ["a", 100],
    ]);
  });

  it.each([
    ["an account", checking(at(12), 2500000), 2500000],
    ["a fund that reports contributions", soundFund(at(12), 2500000, 1000000), 2500000],
    ["a debt", card(at(12), 999999), -999999],
  ])("never reads %s first seen inside the period as a gain or loss", (_, row, change) => {
    const changes = changesOf([checking(at(1), 1000, "base"), row]);

    const started = rowOf(changes, row.productId);
    const groups = groupChanges(changes.rows, changes.from.date);
    expect(started).toMatchObject({
      status: "started",
      change,
      from: null,
      startedOn: "2026-01-12",
      split: null,
    });
    expect(textOf(started)).toContain("Empezó a registrarse el 12-01-2026");
    expect(textOf(started)).not.toMatch(/rentabilidad/i);
    expect(groups.recorded).toEqual([started]);
    expect(groups.raised).toEqual([]);
    expect(groups.lowered).toEqual([]);
  });

  it("does not read a debt that starts or stops being reported as borrowed or paid", () => {
    const base = checking(at(1), 1000);
    const reported = changesOf([base, card(at(1), null), card(at(9), 999999)]);
    const silenced = changesOf([base, card(at(1), 999999), card(at(9), null)]);

    expect(rowOf(reported, "card").status).toBe("debt_reported");
    expect(rowOf(silenced, "card").status).toBe("debt_unreported");
    expect(silenced.change).toBe(999999);
    for (const { rows, from } of [reported, silenced]) {
      expect(groupChanges(rows, from.date).recorded).toHaveLength(1);
    }
  });
});

describe("closed and stale products", () => {
  const base = [checking(at(1), 1000), checking(at(31), 2000)];

  it("explains a product closed inside the period", () => {
    const changes = changesOf(
      [...base, checking(at(1), 5000, "closed"), checking(at(15), 0, "closed")],
      { products: [product("closed", { isActive: false, balanceAsOf: at(15) })] }
    );

    const row = rowOf(changes, "closed");
    expect(row).toMatchObject({ change: -5000, inactive: true });
    expect(textOf(row)).toContain("Cerrado. Último dato: 15-01-2026.");
  });

  it("does not call a product closed when it closed after the period", () => {
    const changes = changesOf([...base, checking(at(1), 5000, "closed")], {
      products: [product("closed", { isActive: false, balanceAsOf: at(50) })],
    });

    expect(rowOf(changes, "closed")).toMatchObject({
      inactive: false,
      lastCheckedOn: null,
    });
  });

  it("explains an inactive product that keeps counting", () => {
    const changes = changesOf([...base, checking(at(1), 5000, "off")], {
      products: [product("off", { isActive: false, balanceAsOf: at(3) })],
    });

    const row = rowOf(changes, "off");
    expect(textOf(row)).toContain("sigue contando con su último saldo, del 03-01-2026");
    expect(groupChanges(changes.rows, changes.from.date).flagged).toEqual([row]);
  });

  it("flags a balance that stopped being read, not one that just did not change", () => {
    const changes = changesOf(
      [...base, checking(at(1), 5000, "stale"), checking(at(1), 5000, "steady")],
      {
        products: [
          product("stale", { balanceAsOf: at(4) }),
          product("steady", { balanceAsOf: at(30) }),
        ],
      }
    );

    const groups = groupChanges(changes.rows, changes.from.date);
    expect(rowOf(changes, "stale").lastCheckedOn).toBe("2026-01-04");
    expect(textOf(rowOf(changes, "stale"))).toContain("Sin datos nuevos desde el 04-01-2026");
    expect(rowOf(changes, "steady").lastCheckedOn).toBeNull();
    expect(groups.flagged.map((row) => row.productId)).toEqual(["stale"]);
    expect(groups.unchanged.map((row) => row.productId)).toEqual(["steady"]);
  });

  it("keeps quiet about a product closed at 0 before the period", () => {
    const changes = changesOf([checking(at(1), 0, "old"), ...base], {
      from: "2026-01-20",
      products: [product("old", { isActive: false, balanceAsOf: at(1) })],
    });

    // 1 January is the point the 20th reads.
    expect(changes.from.date).toBe("2026-01-01");
    expect(groupChanges(changes.rows, changes.from.date).flagged).toEqual([]);
  });

  it("says when no rate converts a product", () => {
    const row = (asOf: Date, balance: number) =>
      observation("coin", asOf, { kind: "crypto", units: balance }, balance, {
        currency: "XYZ",
      });
    const changes = changesOf([row(at(1), 1), row(at(9), 2)]);

    expect(rowOf(changes, "coin")).toMatchObject({ change: 0, convertible: false });
    expect(textOf(rowOf(changes, "coin"))).toContain("Sin tipo de cambio para XYZ");
  });
});

describe("contributions and returns", () => {
  it("does not call a deposit a return", () => {
    const changes = changesOf([
      soundFund(at(1), 1000000, 1000000),
      soundFund(at(20), 2000000, 2000000),
    ]);

    const row = rowOf(changes, "fund");
    expect(row.split).toEqual({ contributions: 1000000, returns: 0 });
    expect(textOf(row)).toContain("Aportes netos +$1.000.000, rentabilidad $0.");
  });

  it("splits a deposit made while the fund lost value", () => {
    const changes = changesOf([
      soundFund(at(1), 1000000, 1000000),
      soundFund(at(20), 1900000, 2000000),
    ]);

    expect(rowOf(changes, "fund").split).toEqual({
      contributions: 1000000,
      returns: -100000,
    });
  });

  it("values a USD split at today's rate", () => {
    const changes = changesOf([stock(at(1), 100, 80, 1), stock(at(20), 260, 200, 2)]);

    expect(rowOf(changes, "stock")).toMatchObject({
      change: 160000,
      split: { contributions: 120000, returns: 40000 },
    });
  });

  it("reads a sold stock's proceeds as a withdrawal", () => {
    const changes = changesOf([stock(at(1), 100, 80, 1), stock(at(20), 0, -30, 0)]);

    expect(rowOf(changes, "stock").split).toEqual({
      contributions: -110000,
      returns: 10000,
    });
  });

  it.each([
    ["contributions are not reported", [fund(at(1), 100), fund(at(20), 200)]],
    ["only one date reports them", [fund(at(1), 100), soundFund(at(20), 200, 150)]],
    ["the profit is missing", [fund(at(1), 100, 100), fund(at(20), 200, 100)]],
    [
      "the figures do not add up (the deposit is not in yet)",
      [soundFund(at(1), 1000, 1000), fund(at(20), 2000, 1000, 0)],
    ],
    [
      "a withdrawal took part of the cost",
      [soundFund(at(1), 1500, 1000), soundFund(at(20), 750, 500)],
    ],
    [
      "a withdrawal in between was covered by a later deposit",
      [
        soundFund(at(1), 1500, 1000),
        soundFund(at(10), 750, 500),
        soundFund(at(20), 1750, 1500),
      ],
    ],
    [
      "shares arrived without a purchase",
      [stock(at(1), 100, 100, 1), stock(at(20), 200, 100, 2)],
    ],
    [
      "a purchase was recorded before its shares",
      [stock(at(1), 100, 100, 1), stock(at(20), 101, 200, 1)],
    ],
  ])("makes no claim when %s", (_, rows) => {
    const changes = changesOf(rows);
    const row = changes.rows[0];

    expect(row.change).not.toBe(0);
    expect(row.split).toBeNull();
    expect(textOf(row)).not.toMatch(/Aportes netos/);
  });

  it("says when an investment cannot be split, and nothing for an account", () => {
    const changes = changesOf([
      fund(at(1), 1000),
      checking(at(1), 1000),
      fund(at(9), 3000),
      checking(at(9), 2000),
    ]);

    expect(textOf(rowOf(changes, "fund"))).toContain("no permiten separar");
    expect(textOf(rowOf(changes, "checking"))).not.toMatch(/rentabilidad/i);
  });
});

describe("dates", () => {
  const legacy: LegacyWealthRow[] = [
    {
      id: "legacy",
      snapshotDate: "2026-01-10",
      patrimonio: 1000,
      deuda: 0,
      fintualBalance: null,
      mercadopagoBalance: null,
      banchileSavings: null,
      notes: null,
    },
  ];
  const rows = [
    checking(at(5), 1000),
    checking(at(12), 2000),
    checking(at(20), 3000),
  ];
  const period = { from: "2026-01-11", to: "2026-01-25" };

  it("refuses dates that only have legacy totals", () => {
    expect(
      buildWealthChanges(legacy, rows, [], book, { ...period, from: "2026-01-10" })
    ).toEqual({
      ok: false,
      refusal: { reason: "legacy_totals", supportedFrom: "2026-01-12" },
    });
  });

  it("refuses dates before anything was recorded", () => {
    expect(
      buildWealthChanges([], rows, [], book, { ...period, from: "2026-01-04" })
    ).toEqual({
      ok: false,
      refusal: { reason: "before_first_record", supportedFrom: "2026-01-05" },
    });
  });

  it("refuses every date without product history", () => {
    const backfill = [{ ...rows[0], source: BACKFILL_SOURCE }];
    for (const snapshots of [[], backfill]) {
      expect(buildWealthChanges([], snapshots, [], book, period)).toEqual({
        ok: false,
        refusal: { reason: "no_history", supportedFrom: null },
      });
    }
  });

  it("reads the latest point on or before each date", () => {
    const changes = changesOf(rows, { from: "2026-01-11", to: "2026-01-19" });

    expect([changes.from.date, changes.to.date]).toEqual(["2026-01-05", "2026-01-12"]);
    expect(changes.change).toBe(1000);
  });

  it("does not show currencies moving: both dates use today's rate", () => {
    const usd = (asOf: Date) =>
      observation("usd", asOf, { kind: "wallet", balance: 5 }, 5, { currency: "USD" });

    const changes = changesOf([usd(at(1)), usd(at(20))]);

    expect(changes.change).toBe(0);
  });

  it("offers only the quick periods that fit", () => {
    expect(periodPresets("2026-01-15", "2026-06-30")).toEqual([
      { label: "1 mes", from: "2026-05-30" },
      { label: "3 meses", from: "2026-03-30" },
      { label: "Todo", from: "2026-01-15" },
    ]);
    expect(periodPresets("2026-06-29", "2026-06-30")).toEqual([
      { label: "Todo", from: "2026-06-29" },
    ]);
  });

  it.each([
    ["2026-03-31", 1, "2026-02-28"],
    ["2028-03-31", 1, "2028-02-29"],
    ["2026-01-15", 3, "2025-10-15"],
    ["2026-01-31", 12, "2025-01-31"],
  ])("goes back from %s by %i months to %s", (day, months, expected) => {
    expect(monthsBefore(day, months)).toBe(expected);
  });
});

describe("apportion", () => {
  it.each([
    [[0.4, 0.4, 0.4], 1],
    [[0.6, 0.6, 0.6], 2],
    [[-0.5, 0.5, 10], 10],
    [[1000, -1000.7], 0],
    [[5, 7], 13],
  ])("splits %j into whole parts that add up to %i", (amounts, total) => {
    const parts = apportion(amounts, total);
    expect(parts.every(Number.isInteger)).toBe(true);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(total);
  });

  it("only moves amounts that have a fraction", () => {
    expect(apportion([1000, 0.5, 2000], 3001)).toEqual([1000, 1, 2000]);
  });
});

// ---------------------------------------------------------------------------
// Properties over invented histories. The generator is seeded, so a failure
// always reproduces from the seed in the test's name.
// ---------------------------------------------------------------------------

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const oddRates: RateBook = {
  provider: { CLP: 1, USD: 987.6543, BTC: 98765432.1, EUR: 1043.219 },
  overrides: [
    {
      institutionId: "i",
      institutionSlug: "demo-2",
      productId: null,
      currency: "USD",
      rate: 991.37,
      source: "Demo",
      reportedAsOf: null,
      observedAt: at(1),
    },
  ],
};

function inventHistory(seed: number) {
  const next = random(seed);
  const pick = <T,>(items: readonly T[]) => items[Math.floor(next() * items.length)];
  const kinds: ProductKind[] = [
    "checking", "wallet", "investment", "stock", "crypto", "credit_card",
    "line_of_credit", "loan", "debit_card",
  ];
  const snapshots: WealthSnapshotRow[] = [];
  const products: WealthProduct[] = [];
  const count = 1 + Math.floor(next() * 9);
  for (let i = 0; i < count; i++) {
    const kind = pick(kinds);
    const currency = pick(["CLP", "CLP", "USD", "EUR", "BTC", "XYZ"]);
    const slug = pick(["demo", "demo-2"]);
    const amount = () => {
      if (next() < 0.1) return 0;
      const value = next() * (currency === "BTC" ? 0.01 : 100000);
      return currency === "CLP" && next() < 0.7 ? Math.round(value) : value;
    };
    let deposited = amount();
    let day = 1 + Math.floor(next() * 40);
    while (day < 90) {
      const value = amount();
      if (next() < 0.5) deposited += amount();
      let metrics: ProductMetrics | Record<string, never> = {};
      if (next() < 0.9) {
        if (kind === "credit_card" || kind === "line_of_credit") {
          metrics = {
            kind,
            available: value,
            ...(next() < 0.6 && { owed: amount() }),
            ...(next() < 0.5 && { limit: value + amount() }),
          };
        } else if (kind === "loan") metrics = { kind, owed: value };
        else if (kind === "investment") {
          metrics = { kind, nav: value, deposited, profit: value - deposited };
        } else if (kind === "stock") {
          metrics = { kind, nav: value, deposited, profit: value - deposited, units: deposited };
        }
      }
      snapshots.push({
        productId: `p${i}`,
        balance: value.toFixed(8),
        metrics,
        asOf: new Date(2026, 0, day, Math.floor(next() * 24), i),
        source: next() < 0.1 ? BACKFILL_SOURCE : "scraper",
        kind,
        currency,
        slug,
      });
      day += next() < 0.2 ? 0.25 : 1 + Math.floor(next() * 15);
    }
    products.push(
      product(`p${i}`, {
        isActive: next() < 0.8,
        balanceAsOf: next() < 0.8 ? at(Math.floor(next() * 90)) : null,
      })
    );
  }
  const legacy: LegacyWealthRow[] =
    next() < 0.5
      ? [
          {
            id: "legacy",
            snapshotDate: `2026-01-${10 + Math.floor(next() * 20)}`,
            patrimonio: 1000000,
            deuda: 0,
            fintualBalance: null,
            mercadopagoBalance: null,
            banchileSavings: null,
            notes: null,
          },
        ]
      : [];
  return { snapshots, products, legacy, next };
}

const SEEDS = Array.from({ length: 200 }, (_, i) => i + 1);

describe("the rows and the chart agree", () => {
  it.each(SEEDS)("history %i", (seed) => {
    const { snapshots, products, legacy, next } = inventHistory(seed);
    const computed = buildWealthSeries(legacy, snapshots, oddRates).filter(
      (point) => point.source === "computed"
    );

    for (let trial = 0; trial < 12 && computed.length >= 2; trial++) {
      const i = Math.floor(next() * (computed.length - 1));
      const j = i + 1 + Math.floor(next() * (computed.length - 1 - i));
      const [a, b] = [computed[i], computed[j]];
      const result = buildWealthChanges(legacy, snapshots, products, oddRates, {
        from: a.snapshotDate,
        to: b.snapshotDate,
      });
      if (!result.ok) throw new Error(result.refusal.reason);
      const { changes } = result;
      const { rows } = changes;
      const side = (role: string) => rows.filter((row) => row.role === role);

      expect(changes.from).toMatchObject({ date: a.snapshotDate, ahorro: a.ahorro });
      expect(changes.to).toMatchObject({ date: b.snapshotDate, ahorro: b.ahorro });
      expect(sumChanges(rows)).toBe(b.ahorro - a.ahorro);
      expect(changes.change).toBe(b.ahorro - a.ahorro);
      expect(sumChanges(side("asset"))).toBe(b.patrimonio - a.patrimonio);
      expect(sumChanges(side("liability"))).toBe(0 - (b.deuda - a.deuda));

      const groups = groupChanges(rows, changes.from.date);
      expect(
        Object.values(groups).reduce((sum, group) => sum + sumChanges(group), 0)
      ).toBe(changes.change);
      expect(Object.values(groups).flat()).toHaveLength(rows.length);

      for (const row of rows) {
        expect(Number.isInteger(row.change)).toBe(true);
        // Rounding to whole pesos moves a row by less than one, on top of
        // the half peso each end may have been rounded by.
        const shown = (row.to ?? 0) - (row.from ?? 0);
        const effect = row.role === "asset" ? row.change : -row.change;
        expect(Math.abs(effect - shown)).toBeLessThanOrEqual(2);
        if (row.from === null) expect(row.status).toBe("started");
        if (row.split) {
          expect(row.status).toBe("changed");
          expect(row.split.contributions + row.split.returns).toBe(row.change);
        }
      }
      for (const row of [...groups.raised, ...groups.lowered]) {
        expect(row.from).not.toBeNull();
      }
    }
  });
});

describe("contributions are never read as returns", () => {
  // Plays deposits, withdrawals and market moves on one investment, one event
  // per observation, and reports `deposited` either net of withdrawals or as
  // the remaining cost. Whatever the split says must be what happened.
  it.each(SEEDS)("investment %i", (seed) => {
    const next = random(seed);
    const costBasis = next() < 0.5;
    let nav = 100000 + Math.round(next() * 900000);
    let deposited = nav;
    let contributed = 0;
    const rows = [soundFund(at(1), nav, deposited)];
    const onlyDeposits = next() < 0.5;
    for (let day = 2; day < 12; day++) {
      const event = next();
      if (event < 0.4) {
        const amount = Math.round(next() * 500000);
        nav += amount;
        deposited += amount;
        contributed += amount;
      } else if (event < 0.6 && !onlyDeposits) {
        const amount = Math.round(next() * nav);
        deposited -= costBasis ? Math.round((deposited * amount) / nav) : amount;
        nav -= amount;
        contributed -= amount;
      } else {
        nav = Math.round(nav * (0.8 + next() * 0.4));
      }
      rows.push(soundFund(at(day), nav, deposited));

      const claimed = netContributions(rows);
      if (claimed !== null) expect(claimed).toBe(contributed);
      if (onlyDeposits) expect(claimed).toBe(contributed);
    }
  });
});
