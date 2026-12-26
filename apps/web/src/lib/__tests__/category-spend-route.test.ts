import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { sql, type SQL } from "drizzle-orm";
import { argOf, createFakeDb, type RecordedQuery } from "./fake-db";
import {
  categories,
  institutions,
  merchantCategoryGroups,
  products,
  transactions,
} from "@/lib/db/schema";
import type { RateBook } from "@/lib/rates";

// The wiring of GET /api/categories/spend: validation before any query, the
// spend filters in the SQL, CLP conversion with the rate book outside a
// product, and the product's own currency inside one. The db is a recording
// double; the aggregation rules are unit-tested in category-spend.test.ts.
// Every id, name and amount is synthetic (see the repo's personal data policy).

const fake = createFakeDb();
vi.mock("@/lib/db", () => ({ db: fake.db }));

const book: RateBook = { provider: { CLP: 1, USD: 1000 }, overrides: [] };
const getRateBook = vi.fn(async () => book);
vi.mock("@/lib/rate-book", () => ({ getRateBook: () => getRateBook() }));

const { GET } = await import("@/app/api/categories/spend/route");

const FOOD = "11111111-1111-4111-8111-111111111111";
const FUN = "22222222-2222-4222-8222-222222222222";
const CARD = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USD_CARD = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CRYPTO = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const TRIP = "33333333-3333-4333-8333-333333333333";

interface Sum {
  key: string | null;
  rubroGroup: string | null;
  rubroLabel: string | null;
  productId: string;
  productName: string;
  productKind: string;
  currency: string;
  institutionSlug: string;
  institutionName: string;
  month: string;
  amount: string;
  rows: string;
  hasRubro: boolean;
}

function sum(over: Partial<Sum>): Sum {
  return {
    key: FOOD,
    rubroGroup: null,
    rubroLabel: null,
    productId: CARD,
    productName: "Tarjeta de prueba",
    productKind: "credit_card",
    currency: "CLP",
    institutionSlug: "banco-uno",
    institutionName: "Banco Uno",
    month: "2026-01",
    amount: "-1000000.00",
    rows: "3",
    hasRubro: false,
    ...over,
  };
}

let world: { sums: Sum[]; product: { currency: string } | null; institution: boolean };

function respond(query: RecordedQuery): unknown {
  const from = argOf(query, "from");
  if (from === categories) {
    return [
      { id: FOOD, name: "Comida", color: "#ff0000", parentId: null },
      { id: FUN, name: "Ocio", color: null, parentId: null },
      { id: TRIP, name: "Viaje de prueba", color: null, parentId: FUN },
    ];
  }
  if (from === merchantCategoryGroups) {
    return [
      { slug: "supermercados", name: "Supermercados", color: "#16a34a" },
      { slug: "restaurantes", name: "Restaurantes y delivery", color: "#f97316" },
      { slug: "otros", name: "Otros", color: "#94a3b8" },
    ];
  }
  if (from === products) return world.product ? [world.product] : [];
  if (from === institutions) return world.institution ? [{ id: "inst" }] : [];
  if (from === transactions) return world.sums;
  return [];
}

function get(query: string) {
  return GET(new NextRequest(`https://dashboard.example/api/categories/spend?${query}`));
}

function spendWhereSql(): string {
  const select = fake.queries.find((q) => argOf(q, "from") === transactions);
  return new PgDialect().sqlToQuery(argOf(select!, "where") as SQL).sql.toLowerCase();
}

/** The spend query's GROUP BY list, rendered. */
function spendGroupBySql(): string {
  const select = fake.queries.find((q) => argOf(q, "from") === transactions);
  const keys = select!.calls.find((c) => c.method === "groupBy")!.args;
  return new PgDialect()
    .sqlToQuery(sql.join(keys.map((k) => sql`${k}`), sql`, `))
    .sql.toLowerCase();
}

/** A partial sum of rows with a merchant category code. */
function coded(code: string, group: string, label: string | null, amount: string): Sum {
  return sum({ key: code, rubroGroup: group, rubroLabel: label, amount });
}

beforeEach(() => {
  fake.reset();
  fake.respondWith(respond);
  getRateBook.mockClear();
  world = { sums: [], product: { currency: "USD" }, institution: true };
});

describe("GET /api/categories/spend validation", () => {
  it.each([
    ["groupBy=month", "from"],
    ["from=2026-02-30&to=2026-03-01", "from"],
    ["from=2026-02-01&to=2026-01-01", "to"],
    ["from=2026-01-01&to=2026-01-31&groupBy=week", "groupBy"],
    ["from=2026-01-01&to=2026-01-31&categoryId=food", "categoryId"],
    ["from=2026-01-01&to=2026-01-31&productId=nope", "productId"],
    ["from=2026-01-01&to=2026-01-31&rubro=a_b", "rubro"],
    ["from=2026-01-01&to=2026-01-31&dimension=foo", "dimension"],
  ])("rejects %s on %s before querying", async (query, field) => {
    const res = await get(query);
    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe(field);
    expect(fake.queries).toHaveLength(0);
  });

  it("404s an unknown product", async () => {
    world.product = null;
    const res = await get(`from=2026-01-01&to=2026-01-31&productId=${CARD}`);
    expect(res.status).toBe(404);
    expect((await res.json()).field).toBe("productId");
  });

  it("404s an unknown institution", async () => {
    world.institution = false;
    const res = await get("from=2026-01-01&to=2026-01-31&institution=banco-nada");
    expect(res.status).toBe(404);
    expect((await res.json()).field).toBe("institution");
  });
});

describe("GET /api/categories/spend", () => {
  it("filters deleted rows, internal transfers and the window", async () => {
    await get("from=2026-01-01&to=2026-01-31&categoryId=none");
    const sql = spendWhereSql();
    expect(sql).toContain('"deleted_at" is null');
    expect(sql).toContain('"is_internal_transfer"');
    expect(sql).toContain('"transaction_date" >=');
    expect(sql).toContain('"transaction_date" <=');
    expect(sql).toContain('"category_id" is null');
  });

  it("converts every product to CLP and counts unconvertible rows", async () => {
    world.sums = [
      sum({ key: FOOD, amount: "-2500000.00" }),
      sum({ key: FUN, productId: USD_CARD, currency: "USD", amount: "-1234.56" }),
      sum({ productId: CRYPTO, currency: "XYZ", amount: "-1.00", rows: "2" }),
      // Unconvertible income is not spend, so it is not counted as missing.
      sum({ productId: CRYPTO, currency: "XYZ", amount: "5.00", rows: "4" }),
    ];
    const res = await get("from=2026-01-01&to=2026-01-31");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(getRateBook).toHaveBeenCalledOnce();
    expect(body.currency).toBe("CLP");
    expect(body.unconvertedCount).toBe(2);
    expect(body.unconvertedIncomeCount).toBe(4);
    expect(body.groups).toBeUndefined();
    expect(body.categories).toEqual([
      expect.objectContaining({ key: FOOD, name: "Comida", amount: 2_500_000 }),
      expect.objectContaining({ key: FUN, amount: 1_234_560 }),
    ]);
    expect(body.total).toBe(3_734_560);
    expect(body).toMatchObject({
      expenses: 3_734_560,
      income: 0,
      net: 3_734_560,
    });
  });

  it("lists income-only groups and flows for one category", async () => {
    world.sums = [
      sum({ productId: CARD, amount: "-1000000.00" }),
      sum({ productId: USD_CARD, productName: "Cuenta de prueba", amount: "2500000.00" }),
    ];
    const scoped = await (
      await get(`from=2026-01-01&to=2026-01-31&categoryId=${FOOD}&groupBy=product`)
    ).json();
    // Nets to income over the scope, so no spend, but the flows stay.
    expect(scoped).toMatchObject({
      total: 0,
      categories: [],
      expenses: 1_000_000,
      income: 2_500_000,
      net: -1_500_000,
    });
    expect(
      scoped.groups.map((g: { key: string; net: number }) => [g.key, g.net])
    ).toEqual([
      [CARD, 1_000_000],
      [USD_CARD, -2_500_000],
    ]);

    const unscoped = await (
      await get("from=2026-01-01&to=2026-01-31&groupBy=product")
    ).json();
    expect(unscoped.groups.map((g: { key: string }) => g.key)).toEqual([CARD]);
  });

  it("keeps a product's own currency", async () => {
    world.sums = [sum({ productId: USD_CARD, currency: "USD", amount: "-1234.56" })];
    const res = await get(`from=2026-01-01&to=2026-01-31&productId=${USD_CARD}`);
    const body = await res.json();
    expect(getRateBook).not.toHaveBeenCalled();
    expect(body.currency).toBe("USD");
    expect(body.total).toBe(1234.56);
    expect(spendWhereSql()).toContain('"product_id" =');
  });

  it("labels product groups with the display name", async () => {
    world.sums = [
      sum({ productId: CARD, amount: "-1000000.00" }),
      sum({
        productId: USD_CARD,
        productName: "Banco Uno - checking",
        productKind: "checking",
        amount: "-2500000.00",
      }),
    ];
    const res = await get("from=2026-01-01&to=2026-01-31&groupBy=product");
    const body = await res.json();
    expect(body.groups.map((g: { key: string; label: string }) => [g.key, g.label])).toEqual([
      [USD_CARD, "Cuenta corriente"],
      [CARD, "Tarjeta de prueba"],
    ]);
  });

  it("fills the window's months when grouped by month", async () => {
    world.sums = [sum({ month: "2026-02" })];
    const res = await get("from=2026-01-01&to=2026-03-31&groupBy=month");
    const body = await res.json();
    expect(body.groups.map((g: { key: string; total: number }) => [g.key, g.total])).toEqual([
      ["2026-01", 0],
      ["2026-02", 1_000_000],
      ["2026-03", 0],
    ]);
  });

  it("rolls subcategories into their parent", async () => {
    world.sums = [
      sum({ key: FUN, amount: "-1000000.00" }),
      sum({ key: TRIP, amount: "-2500000.00" }),
      sum({ key: FOOD, amount: "-999999.00" }),
    ];
    const body = await (await get("from=2026-01-01&to=2026-01-31")).json();
    expect(
      body.categories.map((c: { key: string; amount: number }) => [c.key, c.amount])
    ).toEqual([
      [FUN, 3_500_000],
      [FOOD, 999_999],
    ]);
  });

  it("takes a parent's subcategories into its scope and splits them on request", async () => {
    world.sums = [
      sum({ key: FUN, amount: "-1000000.00" }),
      sum({ key: TRIP, amount: "-2500000.00" }),
    ];
    const body = await (
      await get(`from=2026-01-01&to=2026-01-31&categoryId=${FUN}&split=1`)
    ).json();
    const sql = spendWhereSql();
    expect(sql).toContain('"category_id" in (select');
    expect(sql).toContain('"parent_id" =');
    expect(
      body.categories.map((c: { key: string; name: string }) => [c.key, c.name])
    ).toEqual([
      [TRIP, "Viaje de prueba"],
      [FUN, "Sin subcategoría"],
    ]);
  });

  it("groups a parent's split by subcategory with names and colors", async () => {
    world.sums = [
      sum({ key: FUN, amount: "-1000000.00" }),
      sum({ key: TRIP, amount: "-2500000.00" }),
      sum({ key: TRIP, amount: "999999.00" }),
    ];
    const body = await (
      await get(`from=2026-01-01&to=2026-01-31&categoryId=${FUN}&split=1&groupBy=category`)
    ).json();
    expect(
      body.groups.map((g: { key: string; label: string; net: number }) => [g.key, g.label, g.net])
    ).toEqual([
      [TRIP, "Viaje de prueba", 1_500_001],
      [FUN, "Sin subcategoría", 1_000_000],
    ]);
    expect(body.groups[0].color).toMatch(/^#[0-9a-f]{6}$/);
  });

  it("keeps a subcategory's own name in its scope", async () => {
    world.sums = [sum({ key: TRIP, amount: "-2500000.00" })];
    const body = await (
      await get(`from=2026-01-01&to=2026-01-31&categoryId=${TRIP}`)
    ).json();
    expect(body.categories).toEqual([
      expect.objectContaining({ key: TRIP, name: "Viaje de prueba" }),
    ]);
  });

  it("filters a budget month without a window", async () => {
    const res = await get("month=2026-01-15");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ from: null, to: null, month: "2026-01-01" });
    const sql = spendWhereSql();
    expect(sql).toContain('"scheduled_month" =');
    expect(sql).not.toContain('"transaction_date"');
  });
});

describe("GET /api/categories/spend?dimension=rubro", () => {
  const sums = () => [
    coded("5411", "supermercados", "Supermercados", "-2500000.00"),
    coded("5812", "restaurantes", "Restaurantes", "-1000000.00"),
    coded("5814", "restaurantes", "Comida rápida", "-999999.00"),
    coded("9999", "otros", null, "-999999.00"),
    sum({ key: null, amount: "-1000000.00" }),
    sum({ key: null, amount: "2500000.00" }),
  ];

  it("defaults to categories without coverage", async () => {
    world.sums = [sum({ key: FOOD, amount: "-1000000.00" })];
    const body = await (await get("from=2026-01-01&to=2026-01-31")).json();
    expect(body.dimension).toBe("category");
    expect(body.coverage).toBeUndefined();
    expect(body.categories).toEqual([
      expect.objectContaining({ key: FOOD, name: "Comida", amount: 1_000_000 }),
    ]);
    expect(spendGroupBySql()).toContain('"category_id"');
    expect(spendGroupBySql()).not.toContain("merchant_category_group(");
    expect(
      fake.queries.some((q) => argOf(q, "from") === merchantCategoryGroups)
    ).toBe(false);
  });

  it.each([
    ["an expense", "-1000000.00", "CLP", true],
    ["income only", "1000000.00", "CLP", false],
    ["an expense left out for its currency", "-1.00", "XYZ", false],
  ])("says whether the chart has rubros: %s", async (_, amount, currency, expected) => {
    world.sums = [sum({ amount: "-1000000.00" }), sum({ amount, currency, hasRubro: true })];
    const body = await (await get("from=2026-01-01&to=2026-01-31")).json();
    expect(body.hasRubro).toBe(expected);
  });

  it("groups by code into rubro groups with Sin rubro and coverage", async () => {
    world.sums = sums();
    const body = await (
      await get("from=2026-01-01&to=2026-01-31&dimension=rubro")
    ).json();
    const groupBy = spendGroupBySql();
    expect(groupBy).toContain('transaction_merchant_category("transactions")');
    expect(groupBy).toContain("merchant_category_group(");
    expect(groupBy).not.toContain('"category_id"');
    expect(fake.queries.some((q) => argOf(q, "from") === categories)).toBe(false);
    expect(body.dimension).toBe("rubro");
    expect(
      body.categories.map((c: { key: string | null; name: string; amount: number }) => [
        c.key,
        c.name,
        c.amount,
      ])
    ).toEqual([
      ["supermercados", "Supermercados", 2_500_000],
      ["restaurantes", "Restaurantes y delivery", 1_999_999],
      ["otros", "Otros", 999_999],
      [null, "Sin rubro", 1_000_000],
    ]);
    expect(body.coverage).toEqual({
      expenses: 6_499_998,
      withRubro: 5_499_998,
      percent: (5_499_998 / 6_499_998) * 100,
    });
  });

  it("keeps codes apart when split", async () => {
    world.sums = sums();
    const body = await (
      await get("from=2026-01-01&to=2026-01-31&dimension=rubro&split=1")
    ).json();
    expect(
      body.categories.map((c: { key: string | null; name: string }) => [c.key, c.name])
    ).toEqual([
      ["5411", "Supermercados"],
      ["5812", "Restaurantes"],
      ["5814", "Comida rápida"],
      ["9999", "MCC 9999"],
      [null, "Sin rubro"],
    ]);
  });

  it("groups by the dimension with rubro labels and colors", async () => {
    world.sums = sums();
    const body = await (
      await get("from=2026-01-01&to=2026-01-31&dimension=rubro&groupBy=category")
    ).json();
    expect(
      body.groups.map((g: { key: string; label: string; color: string }) => [
        g.key,
        g.label,
        g.color,
      ])
    ).toEqual([
      ["supermercados", "Supermercados", "#16a34a"],
      ["restaurantes", "Restaurantes y delivery", "#f97316"],
      ["none", "Sin rubro", "#cbd5e1"],
      ["otros", "Otros", "#94a3b8"],
    ]);
  });

  it.each([
    ["a category's rubros", `dimension=rubro&categoryId=${FOOD}`, ["supermercados", "none"]],
    ["a rubro's codes", "dimension=rubro&split=1&rubro=supermercados,none", ["5411", "none"]],
    ["the whole window", "dimension=rubro", ["supermercados"]],
  ])("lists income-only groups only for one category or rubro: %s", async (_, query, keys) => {
    world.sums = [
      coded("5411", "supermercados", "Supermercados", "-1000000.00"),
      sum({ key: null, amount: "2500000.00" }),
    ];

    const body = await (
      await get(`from=2026-01-01&to=2026-01-31&groupBy=category&${query}`)
    ).json();

    expect(body.groups.map((g: { key: string }) => g.key)).toEqual(keys);
  });

  it("still filters by category", async () => {
    await get(`from=2026-01-01&to=2026-01-31&dimension=rubro&categoryId=${FOOD}`);
    expect(spendWhereSql()).toContain('"category_id" in (select');
  });
});
