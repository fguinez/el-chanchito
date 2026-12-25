import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { fetchTransactionRows, type TransactionPosition } from "@/lib/transactions-page";

// The `rubro` filter of GET /api/transactions and GET /api/categories/spend
// against a real PostgreSQL. Runs only with TEST_DATABASE_URL naming a
// disposable server (`make test-db-up` starts one): the suite creates its own
// chanchito_test_* database, applies every migration with migrate.mjs, and
// drops it at the end. Without the variable it is skipped. Every name and
// amount is synthetic.

vi.mock("@/lib/rate-book", () => ({
  getRateBook: async () => ({ provider: { CLP: 1 }, overrides: [] }),
}));

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const MIGRATE = path.resolve(__dirname, "../../../../../packages/db-schema/migrate.mjs");
const JANUARY = "from=2026-01-01&to=2026-01-31";

interface Row extends TransactionPosition {
  description: string;
  amount: number;
}

describe.skipIf(!ADMIN_URL)("rubro filter (real PostgreSQL)", () => {
  const dbName = `chanchito_test_${randomUUID().replace(/-/g, "")}`;
  let admin: ReturnType<typeof postgres>;
  let sql: ReturnType<typeof postgres>;
  let spendRoute: typeof import("@/app/api/categories/spend/route");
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
    const [product] = await sql`
      INSERT INTO products (account_id, name, kind, currency, slug)
      VALUES (${account.id}, 'Cuenta de prueba', 'checking', 'CLP', 'prueba')
      RETURNING id`;
    const [category] = await sql`
      INSERT INTO categories (name) VALUES ('Prueba Hogar') RETURNING id`;
    home = category.id;

    const txn = (
      description: string,
      amount: number,
      { mcc = null, assigned = null, category = null, day = "2026-01-10" }: {
        mcc?: string | null;
        assigned?: string | null;
        category?: string | null;
        day?: string;
      } = {}
    ) => sql`
      INSERT INTO transactions (product_id, description, amount, transaction_date,
        source, category_id, is_manually_categorized, merchant_category_code,
        assigned_merchant_category_code)
      VALUES (${product.id}, ${description}, ${amount}, ${day}, 'test', ${category},
        true, ${mcc}, ${assigned})`;
    await txn("SUPER", -1000, { mcc: "5411", category: home });
    await txn("SUPER FEBRERO", -1000, { mcc: "5411", day: "2026-02-10" });
    await txn("SUPER ASIGNADO", -2000, { assigned: "5411" });
    await txn("RESTAURANTE", -4000, { mcc: "5812" });
    await txn("COMIDA RAPIDA", -8000, { mcc: "5814" });
    // Unlisted codes, in a group only through merchant_category_group().
    await txn("AEROLINEA", -16000, { mcc: "3999" });
    await txn("CODIGO SIN LISTAR", -32000, { mcc: "0001" });
    await txn("SIN RUBRO", -64000, { category: home });

    const list = await import("@/app/api/transactions/route");
    spendRoute = await import("@/app/api/categories/spend/route");
    vi.stubGlobal("fetch", (path: string) =>
      list.GET(new NextRequest(new URL(path, "https://dashboard.example")))
    );
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    await sql?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  });

  /** Every row the filter keeps, read two at a time. */
  async function list(query: string): Promise<Row[]> {
    const rows: Row[] = [];
    let hasMore = true;
    while (hasMore) {
      const page = await fetchTransactionRows<Row>(`${JANUARY}&${query}`, {
        after: rows.at(-1) ?? null,
        count: 2,
      });
      rows.push(...page.rows);
      hasMore = page.hasMore;
    }
    return rows;
  }

  async function spend(query: string) {
    const res = await spendRoute.GET(
      new NextRequest(`https://dashboard.example/api/categories/spend?${JANUARY}&${query}`)
    );
    expect(res.status).toBe(200);
    return res.json();
  }

  it.each([
    ["supermercados", ["SUPER", "SUPER ASIGNADO"]],
    ["restaurantes", ["COMIDA RAPIDA", "RESTAURANTE"]],
    ["5812", ["RESTAURANTE"]],
    ["viajes", ["AEROLINEA"]],
    ["otros", ["CODIGO SIN LISTAR"]],
    ["none", ["SIN RUBRO"]],
    ["none,5814,supermercados", ["COMIDA RAPIDA", "SIN RUBRO", "SUPER", "SUPER ASIGNADO"]],
    ["inexistente", []],
  ])("lists every page of rubro %s", async (rubro, expected) => {
    const rows = await list(`rubro=${rubro}`);
    expect(rows.map((r) => r.description).sort()).toEqual(expected);
  });

  it("combines with a category and a search", async () => {
    const descriptions = async (query: string) =>
      (await list(query)).map((r) => r.description);
    expect(await descriptions(`rubro=supermercados&categoryId=${home}`)).toEqual(["SUPER"]);
    expect(await descriptions("rubro=supermercados&q=asignado")).toEqual(["SUPER ASIGNADO"]);
  });

  it("lists behind each rubro slice the rows it adds up", async () => {
    const { categories, hasRubro } = await spend("dimension=rubro");
    expect(hasRubro).toBe(true);
    expect(categories).toHaveLength(5);
    for (const { key, amount } of categories) {
      const rows = await list(`rubro=${key ?? "none"}`);
      expect(rows.reduce((sum, r) => sum - r.amount, 0)).toBe(amount);
    }
  });

  it("narrows the category chart to a rubro, and the rubro chart to a category", async () => {
    const entries = (body: { categories: { key: string | null; amount: number }[] }) =>
      body.categories.map((c) => [c.key, c.amount]);
    expect(entries(await spend("rubro=supermercados"))).toEqual([
      [home, 1000],
      [null, 2000],
    ]);
    expect(entries(await spend(`dimension=rubro&categoryId=${home}`))).toEqual([
      ["supermercados", 1000],
      [null, 64000],
    ]);
    expect((await spend("rubro=none")).hasRubro).toBe(false);
  });
});
