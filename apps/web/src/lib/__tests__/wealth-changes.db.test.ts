import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { WealthChanges } from "@/lib/wealth-changes";

// GET /api/wealth/changes against a real PostgreSQL, next to the series of
// GET /api/wealth it must add up to. Runs only with TEST_DATABASE_URL naming a
// disposable server: the suite creates its own chanchito_test_* database,
// applies every migration with migrate.mjs, and drops it at the end. Without
// the variable it is skipped. Provider rates are stubbed so nothing reaches
// the network. Every name and amount is synthetic.

vi.mock("@/lib/rate-book", () => ({
  getRateBook: async () => ({ provider: { CLP: 1, USD: 987.65 }, overrides: [] }),
}));

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const MIGRATE = path.resolve(__dirname, "../../../../../packages/db-schema/migrate.mjs");

type SeriesPoint = { snapshotDate: string; source: string; ahorro: number };

describe.skipIf(!ADMIN_URL)("wealth changes (real PostgreSQL)", () => {
  const dbName = `chanchito_test_${randomUUID().replace(/-/g, "")}`;
  let admin: ReturnType<typeof postgres>;
  let sql: ReturnType<typeof postgres>;
  let wealth: typeof import("@/app/api/wealth/route");
  let route: typeof import("@/app/api/wealth/changes/route");
  let accountId: string;

  async function addProduct(
    slug: string,
    kind: string,
    observations: [day: number, balance: number, metrics: object][],
    { currency = "CLP", active = true }: { currency?: string; active?: boolean } = {}
  ) {
    const last = observations[observations.length - 1];
    const [product] = await sql`
      INSERT INTO products (account_id, kind, name, default_name, slug, currency,
        is_active, current_balance, balance_as_of)
      VALUES (${accountId}, ${kind}, ${`Demo ${slug}`}, ${`Demo ${slug}`}, ${slug},
        ${currency}, ${active}, ${last[1]}, ${new Date(2026, 2, last[0], 22, 30)})
      RETURNING id`;
    for (const [day, balance, metrics] of observations) {
      // 22:30 in Chile is already the next day in UTC.
      await sql`
        INSERT INTO product_snapshots (product_id, balance, metrics, as_of, source)
        VALUES (${product.id}, ${balance}, ${sql.json({ kind, ...metrics } as never)},
          ${new Date(2026, 2, day, 22, 30)}, 'scraper')`;
    }
  }

  const ask = (query: string) =>
    route.GET(
      new NextRequest(`https://dashboard.example/api/wealth/changes?${query}`)
    );

  beforeAll(async () => {
    admin = postgres(ADMIN_URL as string, { max: 1 });
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const url = new URL(ADMIN_URL as string);
    url.pathname = `/${dbName}`;
    execFileSync(process.execPath, [MIGRATE], {
      env: { ...process.env, DATABASE_URL: url.toString() },
      stdio: "ignore",
    });
    process.env.DATABASE_URL = url.toString();
    sql = postgres(url.toString(), { max: 1, onnotice: () => {} });
    wealth = await import("@/app/api/wealth/route");
    route = await import("@/app/api/wealth/changes/route");
  });

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  });

  beforeEach(async () => {
    await sql`TRUNCATE wealth_snapshots, product_snapshots, transactions, products,
      accounts, institutions, users CASCADE`;
    const [user] = await sql`INSERT INTO users (name) VALUES ('Usuario de prueba') RETURNING id`;
    const [inst] = await sql`
      INSERT INTO institutions (slug, name) VALUES ('banco-de-prueba', 'Banco de Prueba')
      RETURNING id`;
    const [account] = await sql`
      INSERT INTO accounts (user_id, institution_id) VALUES (${user.id}, ${inst.id})
      RETURNING id`;
    accountId = account.id;

    await addProduct("cuenta", "checking", [
      [2, 2500000, { balance: 2500000 }],
      [9, 1000000, { balance: 1000000 }],
    ]);
    await addProduct("tarjeta", "credit_card", [
      [2, 1000, { available: 1000, owed: 999999 }],
      [9, 1000000, { available: 1000000, owed: 0 }],
    ]);
    await addProduct(
      "accion",
      "stock",
      [
        [2, 100.33, { nav: 100.33, deposited: 100, profit: 0.33, units: 1 }],
        [9, 210.77, { nav: 210.77, deposited: 200, profit: 10.77, units: 2 }],
      ],
      { currency: "USD" }
    );
    await addProduct("fondo", "investment", [[5, 1000000, { nav: 1000000 }]]);
    await addProduct(
      "deposito",
      "term_deposit",
      [
        [2, 1000000, { balance: 1000000 }],
        [5, 0, { balance: 0 }],
      ],
      { active: false }
    );
  });

  it("adds up to the difference between the same two points of the series", async () => {
    const series: SeriesPoint[] = await (await wealth.GET()).json();
    const response = await ask("from=2026-03-02&to=2026-03-09");
    const changes: WealthChanges = await response.json();

    const ahorro = (day: string) =>
      series.find((point) => point.snapshotDate === day)!.ahorro;
    expect(response.status).toBe(200);
    expect(series.map((point) => point.snapshotDate)).toEqual([
      "2026-03-02",
      "2026-03-05",
      "2026-03-09",
    ]);
    expect(changes.change).toBe(ahorro("2026-03-09") - ahorro("2026-03-02"));
    expect(changes.rows.reduce((sum, row) => sum + row.change, 0)).toBe(changes.change);

    const rows = Object.fromEntries(changes.rows.map((row) => [row.slug, row]));
    expect(rows.cuenta).toMatchObject({ change: -1500000, name: "Demo cuenta" });
    expect(rows.tarjeta.change).toBe(999999);
    expect(rows.accion.split!.contributions).toBe(98765);
    expect(rows.fondo).toMatchObject({ status: "started", startedOn: "2026-03-05" });
    expect(rows.deposito).toMatchObject({
      change: -1000000,
      inactive: true,
      lastCheckedOn: "2026-03-05",
      institutionName: "Banco de Prueba",
    });
  });

  it("refuses a start before the supported range and says why", async () => {
    await sql`INSERT INTO wealth_snapshots (snapshot_date, patrimonio, deuda)
      VALUES ('2026-03-02', 2500000, 0)`;

    const response = await ask("from=2026-03-02&to=2026-03-09");

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      field: "from",
      reason: "legacy_totals",
      supportedFrom: "2026-03-05",
      error: expect.stringContaining("2026-03-05 or later"),
    });
  });

  it.each([
    ["from=2026-03-02", "to"],
    ["from=2026-02-30&to=2026-03-09", "from"],
    ["from=2026-03-09&to=2026-03-02", "to"],
    ["from=2026-03-09&to=2026-03-09", "to"],
  ])("answers 400 for ?%s", async (query, field) => {
    const response = await ask(query);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ field });
  });
});
