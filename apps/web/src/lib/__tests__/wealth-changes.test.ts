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
  observation("fund", asOf, { kind: "investment", nav, deposited, profit }, nav, {
    slug: "fintual",
  });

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

  it("tells the first balance from what moved after it", () => {
    const base = checking(at(1), 1000, "base");
    const changes = changesOf([
      base,
      soundFund(at(5), 1000000, 1000000),
      soundFund(at(20), 1900000, 1000000),
      card(at(5), 900000),
      card(at(20), 100000),
    ]);

    expect(rowOf(changes, "fund")).toMatchObject({ change: 1900000, startedWith: 1000000 });
    expect(textOf(rowOf(changes, "fund"))).toContain(
      "Desde entonces pasó de $1.000.000 a $1.900.000."
    );
    expect(textOf(rowOf(changes, "card"))).toContain(
      "Desde entonces la deuda pasó de $900.000 a $100.000."
    );
  });

  it("never states an unreported debt as zero", () => {
    const base = checking(at(1), 1000);
    const always = changesOf([base, card(at(1), null), checking(at(9), 2000)]);
    const fresh = changesOf([base, checking(at(9), 2000), card(at(9), null)]);

    for (const { rows, from } of [always, fresh]) {
      const row = rows.find((r) => r.productId === "card")!;
      expect(textOf(row)).toContain("La institución no informa la deuda: cuenta como $0.");
      expect(textOf(row)).not.toMatch(/Deuda: \$0/);
      expect(groupChanges(rows, from.date).flagged).toEqual([row]);
    }
  });

  it("says where each product started and ended", () => {
    const usd = (asOf: Date, balance: number) =>
      observation("usd", asOf, { kind: "wallet", balance }, balance, { currency: "USD" });
    const changes = changesOf([
      checking(at(1), 1000), checking(at(9), 3000),
      card(at(1), 5000), card(at(9), 2000),
      usd(at(1), 1), usd(at(9), 2),
    ]);

    expect(textOf(rowOf(changes, "checking"))).toBe("De $1.000 a $3.000.");
    expect(textOf(rowOf(changes, "card"))).toBe("Deuda: de $5.000 a $2.000.");
    expect(textOf(rowOf(changes, "usd"))).toBe("De $1.000 a $2.000, al tipo de cambio de hoy.");
  });

  it("does not read a debt that starts or stops being reported as borrowed or paid", () => {
    const base = checking(at(1), 1000);
    const reported = changesOf([base, card(at(1), null), card(at(9), 999999)]);
    const silenced = changesOf([base, card(at(1), 999999), card(at(9), null)]);

    expect(rowOf(reported, "card").status).toBe("debt_reported");
    expect(rowOf(silenced, "card").status).toBe("debt_unreported");
    expect(silenced.change).toBe(999999);
    expect(textOf(rowOf(silenced, "card"))).toBe(
      "La deuda dejó de informarse y cuenta como $0. Antes: $999.999."
    );
    expect(textOf(rowOf(reported, "card"))).toContain("empezó a informarse el 09-01-2026");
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
          product("stale", { balanceAsOf: at(28) }),
          // Two days late is still on schedule.
          product("steady", { balanceAsOf: at(29) }),
        ],
      }
    );

    const groups = groupChanges(changes.rows, changes.from.date);
    expect(rowOf(changes, "stale").lastCheckedOn).toBe("2026-01-28");
    expect(textOf(rowOf(changes, "stale"))).toContain("Sin datos nuevos desde el 28-01-2026");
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

  it("does not miss a rate for a product that never held anything", () => {
    const empty = observation("coin", at(1), { kind: "crypto", units: 0 }, 0, {
      currency: "XYZ",
    });

    expect(rowOf(changesOf([empty, checking(at(9), 1000)]), "coin").convertible).toBe(true);
  });

  it("says that a coin is valued at today's price", () => {
    const coin = (asOf: Date, units: number) =>
      observation("coin", asOf, { kind: "crypto", units }, units, { currency: "BTC" });
    const rates = { ...book, provider: { ...book.provider, BTC: 100000 } };
    const changes = changesOf([coin(at(1), 1), coin(at(9), 2)], { rates });

    expect(textOf(rowOf(changes, "coin"))).toBe(
      "De $100.000 a $200.000, al precio de hoy."
    );
  });

  it("does not call a product closed when its 0 only means unknown", () => {
    const off = { isActive: false, balanceAsOf: at(9) };
    const coin = (asOf: Date) =>
      observation("coin", asOf, { kind: "crypto", units: 5 }, 5, { currency: "XYZ" });
    const changes = changesOf(
      [...base, coin(at(1)), card(at(1), 900000), card(at(9), null)],
      { products: [product("coin", off), product("card", off)] }
    );

    for (const id of ["coin", "card"]) {
      expect(textOf(rowOf(changes, id))).toContain("Inactivo. Último dato: 09-01-2026.");
      expect(textOf(rowOf(changes, id))).not.toContain("Cerrado");
    }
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
    const changes = changesOf([stock(at(1), 100, 80, 1), stock(at(20), 260, 200, 2.1)]);

    expect(rowOf(changes, "stock")).toMatchObject({
      change: 160000,
      split: { contributions: 120000, returns: 40000 },
    });
  });

  it("never turns a rounded peso of a USD purchase into a return", () => {
    const bought = (productId: string) =>
      [stock(at(1), 10, 10, 10), stock(at(20), 11, 11, 11)].map((row) => ({
        ...row,
        productId,
      }));
    const changes = changesOf([...bought("a"), ...bought("b")], {
      rates: { ...book, provider: { CLP: 1, USD: 987.6543 } },
    });

    // 987,65 each and 1.975 together: one of the rows rounds down.
    expect(changes.rows.map((row) => row.split)).toEqual([
      { contributions: 988, returns: 0 },
      { contributions: 987, returns: 0 },
    ]);
  });

  it("reads a sold stock's proceeds as a withdrawal", () => {
    const changes = changesOf([stock(at(1), 100, 80, 1), stock(at(20), 0, -25, 0)]);

    expect(rowOf(changes, "stock").split).toEqual({
      contributions: -105000,
      returns: 5000,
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
      "shares arrived along with a purchase",
      [stock(at(1), 1000, 1000, 10), stock(at(20), 2100, 1100, 21)],
    ],
    [
      "a stock does not say its units",
      [1, 20].map((day) => {
        const row = stock(at(day), 100 + day, 100, 1);
        return { ...row, metrics: { ...row.metrics, units: undefined } as ProductMetrics };
      }),
    ],
    [
      "the figures miss by more than their rounding",
      [soundFund(at(1), 1000, 1000), fund(at(20), 1100, 1000, 97)],
    ],
    [
      "a goal had its deposit before its value",
      [soundFund(at(1), 0, 1000), soundFund(at(20), 1000, 1000)],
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

  it("does not split a source that may report the remaining cost", () => {
    // 250 withdrawn at a loss and 600 deposited between two scrapes: the
    // figures would read as 100 contributed and 250 earned.
    const changes = changesOf(
      [soundFund(at(1), 500, 1000), soundFund(at(20), 850, 1100)].map((row) => ({
        ...row,
        slug: "banchile",
      }))
    );

    expect(changes.rows[0].split).toBeNull();
    expect(textOf(changes.rows[0])).toContain("no permiten separar");
  });

  it("only looks at the observations inside the period", () => {
    const withdrawn = [soundFund(at(1), 2000, 2000), soundFund(at(5), 1000, 1000)];
    const inside = [soundFund(at(10), 1500, 1500)];
    const later = [soundFund(at(25), 100, 100)];

    const changes = changesOf([...withdrawn, ...inside, ...later], {
      from: "2026-01-05",
      to: "2026-01-10",
    });

    expect(rowOf(changes, "fund").split).toEqual({ contributions: 500, returns: 0 });
  });

  it("tells a deposit that a loss of the same size hid", () => {
    const changes = changesOf([soundFund(at(1), 1000, 1000), soundFund(at(9), 1000, 1500)]);

    const row = rowOf(changes, "fund");
    expect(row).toMatchObject({
      change: 0,
      split: { contributions: 500, returns: -500 },
    });
    expect(groupChanges(changes.rows, changes.from.date).flagged).toEqual([row]);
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
          expect(["changed", "unchanged"]).toContain(row.status);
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
  // Plays deposits, withdrawals and market moves, up to three between two
  // observations. Whatever the split says must be what happened.
  it.each(SEEDS)("goal %i", (seed) => {
    const next = random(seed);
    const onlyDeposits = next() < 0.5;
    let nav = 100000 + Math.round(next() * 900000);
    let deposited = nav;
    let contributed = 0;
    const rows = [soundFund(at(1), nav, deposited)];
    for (let day = 2; day < 12; day++) {
      for (let events = 1 + Math.floor(next() * 3); events > 0; events--) {
        const event = next();
        if (event < 0.4) {
          const amount = Math.round(next() * 500000);
          nav += amount;
          deposited += amount;
          contributed += amount;
        } else if (event < 0.6 && !onlyDeposits) {
          const amount = Math.round(next() * nav);
          nav -= amount;
          deposited -= amount;
          contributed -= amount;
        } else {
          nav = Math.round(nav * (0.8 + next() * 0.4));
        }
      }
      rows.push(soundFund(at(day), nav, deposited));

      const claimed = netContributions(rows);
      if (claimed !== null) expect(claimed).toBe(contributed);
      if (onlyDeposits) expect(claimed).toBe(contributed);
    }
  });

  // Purchases, sales and shares transferred in or out, never all at once in a
  // way that nets out: a transfer of over a quarter of the position is never
  // absorbed into the split.
  it.each(SEEDS)("stock %i", (seed) => {
    const next = random(seed);
    let units = 10;
    let price = 100;
    let deposited = 1000;
    let traded = 0;
    let transferred = false;
    const rows = [stock(at(1), units * price, deposited, units)];
    for (let day = 2; day < 12; day++) {
      const bought = next() < 0.5 ? next() * 5 : next() < 0.4 ? -next() * units * 0.5 : 0;
      units += bought;
      deposited += bought * price;
      traded += bought * price;
      if (next() < 0.1) {
        units += units * (0.25 + next()) + 3 * Math.abs(bought);
        transferred = true;
      }
      price *= 0.97 + next() * 0.06;
      rows.push(stock(at(day), units * price, deposited, units));

      const claimed = netContributions(rows);
      if (transferred) expect(claimed).toBeNull();
      else expect(claimed).toBeCloseTo(traded, 4);
    }
  });
});
