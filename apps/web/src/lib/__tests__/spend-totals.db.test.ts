import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  spendBreakdown,
  type CategorySpendResponse,
  type SpendBreakdownEntry,
} from "@/lib/category-spend";
import { categoryMonthMatrix } from "@/lib/category-trends";
import { clpTotals, type CurrencyAmount } from "@/lib/transactions";

// One set of movements read as the Gastos cards, the chart, the month table and
// the detail panel read it, against a real PostgreSQL: each figure must equal
// the hand-made sum and lead to the others through its breakdown. Runs only
// with TEST_DATABASE_URL naming a disposable server (`make test-db-up` starts
// one): the suite creates its own chanchito_test_* database, applies every
// migration with migrate.mjs, and drops it at the end. Every name and amount is
// synthetic.

vi.mock("@/lib/rate-book", () => ({
  getRateBook: async () => ({ provider: { CLP: 1, USD: 1000 }, overrides: [] }),
}));

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const MIGRATE = path.resolve(__dirname, "../../../../../packages/db-schema/migrate.mjs");
const JANUARY = "from=2026-01-01&to=2026-01-31";
const BOTH = "from=2026-01-01&to=2026-02-28";

describe.skipIf(!ADMIN_URL)("spending totals across pages (real PostgreSQL)", () => {
  const dbName = `chanchito_test_${randomUUID().replace(/-/g, "")}`;
  let admin: ReturnType<typeof postgres>;
  let sql: ReturnType<typeof postgres>;
  let spendRoute: typeof import("@/app/api/categories/spend/route");
  let listRoute: typeof import("@/app/api/transactions/route");
  let food: string;
  let fun: string;

  beforeAll(async () => {
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${dbName}`;
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    execFileSync(process.execPath, [MIGRATE], {
      env: { ...process.env, DATABASE_URL: url.href },
      stdio: "pipe",
    });
    process.env.DATABASE_URL = url.href;
    sql = postgres(url.href, { max: 1, onnotice: () => {} });
    const [user] = await sql`
      INSERT INTO users (name) VALUES ('Persona Sintetica') RETURNING id`;
    const [account] = await sql`
      INSERT INTO accounts (user_id, institution_id)
      SELECT ${user.id}, id FROM institutions WHERE slug = 'manual' RETURNING id`;
    const products = await sql`
      INSERT INTO products (account_id, name, kind, currency, slug)
      VALUES (${account.id}, 'Cuenta de prueba', 'checking', 'CLP', 'pesos'),
        (${account.id}, 'Cuenta de prueba', 'checking', 'USD', 'dolares')
      RETURNING id, currency`;
    const categories = await sql`
      INSERT INTO categories (name) VALUES ('Prueba Comida'), ('Prueba Ocio')
      RETURNING id`;
    [food, fun] = categories.map((c) => c.id);

    const txn = (
      amount: number,
      category: string | null,
      { date = "2026-01-10", currency = "CLP", transfer = false, pending = false } = {}
    ) => sql`
      INSERT INTO transactions (product_id, description, amount, transaction_date,
        source, category_id, is_manually_categorized, is_internal_transfer, is_pending)
      VALUES (${products.find((p) => p.currency === currency)!.id}, 'MOVIMIENTO DE PRUEBA',
        ${amount}, ${date}, 'test', ${category}, true, ${transfer}, ${pending})`;
    await txn(-100_000, food);
    await txn(30_000, food);
    await txn(-7_000, food, { pending: true });
    await txn(-10, food, { currency: "USD" });
    await txn(-500_000, food, { transfer: true });
    await txn(20_000, food, { date: "2026-02-05" });
    await txn(-40_000, fun);
    await txn(50_000, fun);
    await txn(-60_000, null);
    await txn(5_000, null);

    spendRoute = await import("@/app/api/categories/spend/route");
    listRoute = await import("@/app/api/transactions/route");
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  });

  const request = (route: string, query: string) =>
    new NextRequest(`https://dashboard.example/api/${route}?${query}`);
  const spend = async (query: string): Promise<CategorySpendResponse> =>
    (await spendRoute.GET(request("categories/spend", query))).json();
  const cards = async (query: string) => {
    const rows: CurrencyAmount[] = await (
      await listRoute.GET(request("transactions", query))
    ).json();
    return clpTotals(rows);
  };
  const lines = (entries: SpendBreakdownEntry[]) =>
    entries.map((e) => [e.key, e.expenses, e.refunds, e.total]);

  it("explains the chart from the gross expenses of the cards", async () => {
    const chart = await spend(JANUARY);
    const breakdown = spendBreakdown([chart]);

    expect(chart.total).toBe(147_000);
    expect(breakdown).toMatchObject({ expenses: 217_000, refunds: 70_000, total: 147_000 });
    expect(lines(breakdown.entries)).toEqual([
      [food, 117_000, 30_000, 87_000],
      [fun, 40_000, 40_000, 0],
      [null, 60_000, 0, 60_000],
    ]);
    const { expenses, otherCurrencyCount } = await cards(JANUARY);
    expect(otherCurrencyCount).toBe(1);
    expect(-expenses + breakdown.convertedExpenses).toBe(breakdown.expenses);
  });

  it("gives each breakdown line the figures of its panel", async () => {
    const { entries } = spendBreakdown([await spend(JANUARY)]);

    const foodPanel = await spend(`${JANUARY}&categoryId=${food}`);
    expect(foodPanel).toMatchObject({ expenses: 117_000, income: 30_000, net: 87_000 });
    expect(foodPanel.net).toBe(entries[0].total);
    const unassigned = await spend(`${JANUARY}&categoryId=none`);
    expect(unassigned).toMatchObject({ expenses: 60_000, income: 5_000, net: 55_000 });
    expect(unassigned.expenses).toBe(entries[2].total);
  });

  it("explains a month table that a later refund does not lower", async () => {
    const chart = await spend(`${BOTH}&groupBy=month`);
    const groups = chart.groups!;
    const { rows, totals } = categoryMonthMatrix(groups, ["2026-01", "2026-02"]);
    const breakdown = spendBreakdown(groups);

    expect(chart.total).toBe(127_000);
    expect(totals.total).toBe(147_000);
    expect(breakdown).toMatchObject({ total: 147_000, refunds: 70_000, carried: 20_000 });
    const table = rows.find((r) => r.categoryId === food)!;
    const panel = await spend(`${BOTH}&categoryId=${food}`);
    expect(table.total - breakdown.carried).toBe(panel.net);
  });
});
