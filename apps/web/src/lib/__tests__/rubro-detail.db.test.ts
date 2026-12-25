import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { spendExpensesHref, spendKey } from "@/lib/category-spend";
import { parseExpensesFilters } from "@/lib/expenses-filters";
import { merchantCategoryLabelOf, type MerchantCategory } from "@/lib/merchant-category";

// The figures of a rubro's detail panel against a real PostgreSQL: its total,
// its splits and the transactions it lists must agree, with refunds, internal
// transfers and USD rows treated as in the category panel. Runs only with
// TEST_DATABASE_URL naming a disposable server (`make test-db-up` starts one):
// the suite creates its own chanchito_test_* database, applies every migration
// with migrate.mjs, and drops it at the end. Without the variable it is
// skipped. Every name and amount is synthetic.

const USD_RATE = 1000;
vi.mock("@/lib/rate-book", () => ({
  getRateBook: async () => ({ provider: { CLP: 1, USD: USD_RATE }, overrides: [] }),
}));

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const MIGRATE = path.resolve(__dirname, "../../../../../packages/db-schema/migrate.mjs");
const JANUARY = "from=2026-01-01&to=2026-01-31";

describe.skipIf(!ADMIN_URL)("rubro detail figures (real PostgreSQL)", () => {
  const dbName = `chanchito_test_${randomUUID().replace(/-/g, "")}`;
  let admin: ReturnType<typeof postgres>;
  let sql: ReturnType<typeof postgres>;
  let spendRoute: typeof import("@/app/api/categories/spend/route");
  let listRoute: typeof import("@/app/api/transactions/route");
  let home: string;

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
    const [category] = await sql`
      INSERT INTO categories (name) VALUES ('Prueba Hogar') RETURNING id`;
    home = category.id;

    const txn = (
      amount: number,
      mcc: string | null,
      { currency = "CLP", category = null, transfer = false }: {
        currency?: string;
        category?: string | null;
        transfer?: boolean;
      } = {}
    ) => sql`
      INSERT INTO transactions (product_id, description, amount, transaction_date,
        source, category_id, is_manually_categorized, is_internal_transfer,
        merchant_category_code)
      VALUES (${products.find((p) => p.currency === currency)!.id}, 'MOVIMIENTO DE PRUEBA',
        ${amount}, '2026-01-10', 'test', ${category}, true, ${transfer}, ${mcc})`;
    await txn(-8000, "5812");
    await txn(-2, "5812", { currency: "USD" });
    // Refunds: 5814 nets to income, inside a group and a category that spend.
    await txn(-1000, "5814", { category: home });
    await txn(4000, "5814", { category: home });
    await txn(-16000, "5812", { transfer: true });
    // Another group, and rows without a rubro.
    await txn(-32000, "5411", { category: home });
    await txn(-64000, null);
    await txn(2000, null);

    spendRoute = await import("@/app/api/categories/spend/route");
    listRoute = await import("@/app/api/transactions/route");
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  });

  const request = (route: string, query: string) =>
    new NextRequest(`https://dashboard.example/api/${route}?${JANUARY}&${query}`);
  const spend = async (query: string) =>
    (await spendRoute.GET(request("categories/spend", query))).json();
  const listedNet = async (query: string) => {
    const rows: { amount: number; currency: string; isInternalTransfer: boolean }[] = await (
      await listRoute.GET(request("transactions", query))
    ).json();
    return rows
      .filter((r) => !r.isInternalTransfer)
      .reduce((sum, r) => sum - r.amount * (r.currency === "USD" ? USD_RATE : 1), 0);
  };
  const nets = (body: { groups: { key: string; net: number }[] }) =>
    Object.fromEntries(body.groups.map((g) => [g.key, g.net]));

  it.each([
    ["restaurantes", { expenses: 11000, income: 4000, net: 7000 }],
    ["5814", { expenses: 1000, income: 4000, net: -3000 }],
    ["none", { expenses: 64000, income: 2000, net: 62000 }],
  ])("adds up rubro %s the same in its total, splits and list", async (rubro, flows) => {
    expect(await spend(`rubro=${rubro}`)).toMatchObject(flows);

    for (const split of [
      "groupBy=product",
      "groupBy=institution",
      "groupBy=category",
      "groupBy=category&dimension=rubro&split=1",
    ]) {
      const parts = Object.values(nets(await spend(`rubro=${rubro}&${split}`)));
      expect(parts.reduce((sum, net) => sum + net, 0), split).toBe(flows.net);
    }

    expect(await listedNet(`rubro=${rubro}`)).toBe(flows.net);
  });

  it("names a code in the panel as the database does", async () => {
    const listed = await sql<MerchantCategory[]>`
      SELECT code, label, group_slug AS "groupSlug" FROM merchant_category_codes`;
    const codes = await sql<{ code: string; label: string | null }[]>`
      SELECT code, merchant_category_label(code) AS label
      FROM (SELECT lpad(n::text, 4, '0') AS code FROM generate_series(0, 9999) n) all_codes`;
    expect(codes.filter((c) => merchantCategoryLabelOf(c.code, listed) !== c.label)).toEqual([]);
  });

  it("crosses categories and rubros, net income included", async () => {
    expect(nets(await spend("rubro=restaurantes&groupBy=category"))).toEqual({
      none: 10000,
      [home]: -3000,
    });
    const rubros = `categoryId=${home}&dimension=rubro&groupBy=category`;
    expect(nets(await spend(rubros))).toEqual({
      supermercados: 32000,
      restaurantes: -3000,
    });
  });

  it.each([
    ["category", "rubro", "home"],
    ["rubro", "category", "restaurantes"],
    ["rubro", "category", "5812"],
  ] as const)("opens Gastos on the amount a %s panel lists per %s (%s)", async (dimension, cross, name) => {
    const subject = name === "home" ? home : name;
    const param = { category: "categoryId", rubro: "rubro" };
    const scope = `${param[dimension]}=${subject}`;
    const listed: { key: string; net: number }[] = (
      await spend(`${scope}&groupBy=category&dimension=${cross}`)
    ).groups;
    expect(listed.length).toBeGreaterThan(0);

    for (const { key, net } of listed) {
      const href = spendExpensesHref(cross, key, {
        from: "2026-01-01",
        to: "2026-01-31",
        within: { dimension, key: subject },
      });
      const filters = parseExpensesFilters(new URL(href, "https://dashboard.example").searchParams);
      expect(await listedNet(`categoryId=${filters.category}&rubro=${filters.rubro}`)).toBe(net);
      // The donut's selected slice; an entry with net income has none.
      expect(filters.by ?? "category").toBe(cross);
      const { categories } = await spend(`${scope}&dimension=${cross}`);
      const slice = categories.find((c: { key: string | null }) => spendKey(c.key) === key);
      expect(slice?.amount).toBe(net > 0 ? net : undefined);
    }
  });
});
