import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The movements, the reach of each product's data and the Presupuesto items as
// lib/recurring-charges-db reads them from a real PostgreSQL. Runs only with
// TEST_DATABASE_URL naming a disposable server (see rubro-detail.db.test.ts).
// Every name and amount is synthetic.

vi.mock("@/lib/rate-book", () => ({
  getRateBook: async () => ({ provider: { CLP: 1, USD: 1000 }, overrides: [] }),
}));

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const MIGRATE = path.resolve(__dirname, "../../../../../packages/db-schema/migrate.mjs");
// 21:30 on the 18th in Santiago, already the 19th in UTC.
const NOW = new Date("2026-06-19T01:30:00Z");

describe.skipIf(!ADMIN_URL)("recurring charges (real PostgreSQL)", () => {
  const dbName = `chanchito_test_${randomUUID().replace(/-/g, "")}`;
  let admin: ReturnType<typeof postgres>;
  let sql: ReturnType<typeof postgres>;
  let list: typeof import("@/lib/recurring-charges-db").listRecurringCharges;
  let product: Record<string, string>;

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
    const rows = await sql`
      INSERT INTO products (account_id, name, kind, currency, slug)
      VALUES (${account.id}, 'Tarjeta de prueba', 'credit_card', 'CLP', 'pesos'),
        (${account.id}, 'Tarjeta de prueba', 'credit_card', 'USD', 'dolares'),
        (${account.id}, 'Fondo de prueba', 'investment', 'CLP', 'fondo')
      RETURNING id, slug`;
    product = Object.fromEntries(rows.map((r) => [r.slug, r.id]));
    ({ listRecurringCharges: list } = await import("@/lib/recurring-charges-db"));
  }, 60_000);

  beforeEach(async () => {
    await sql`DELETE FROM transactions`;
    await sql`DELETE FROM scraper_runs`;
    await sql`DELETE FROM fixed_expenses`;
    await sql`UPDATE products SET balance_as_of = NULL, is_active = true`;
  });

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  });

  async function charge(
    dates: string[],
    { slug = "pesos", amount = -10_000, source = "scraper", ...flags }: {
      slug?: string;
      amount?: number;
      source?: string;
      is_pending?: boolean;
      deleted_at?: Date;
      deleted_by?: string;
    } = {}
  ) {
    for (const date of dates) {
      await sql`INSERT INTO transactions ${sql({
        product_id: product[slug],
        description: "STREAMING FICTICIO",
        amount,
        transaction_date: date,
        source,
        ...flags,
      })}`;
    }
  }
  const run = (startedAt: string, status = "success") => sql`
    INSERT INTO scraper_runs (method, institution, status, started_at)
    VALUES ('test', 'manual', ${status}, ${startedAt})`;
  /** Complete runs, a week apart, up to and including `to`. */
  const runsUntil = async (to: string) => {
    for (let i = 8; i >= 0; i--) {
      await run(new Date(Date.parse(`${to}T12:00:00Z`) - i * 7 * 86_400_000).toISOString());
    }
  };
  const UNTIL_MAY = ["2026-02-05", "2026-03-05", "2026-04-05", "2026-05-05"];
  const statuses = async () => (await list(NOW)).charges.map((c) => c.status);

  it("lists a charge with its product, cost in pesos and Presupuesto item", async () => {
    await charge([...UNTIL_MAY, "2026-06-05"], { slug: "dolares", amount: -9.5 });
    await charge(UNTIL_MAY, { slug: "fondo" });
    await sql`INSERT INTO fixed_expenses (name, amount) VALUES ('Streaming ficticio', 9500)`;

    const { today, charges } = await list(NOW);

    expect(today).toBe("2026-06-18");
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({
      currency: "USD",
      monthly: 9.5,
      monthlyClp: 9500,
      productName: "Tarjeta de prueba",
      status: "ok",
      budget: { name: "Streaming ficticio", named: true },
    });
  });

  it("claims a missing charge only after a complete run past the margin", async () => {
    await charge(UNTIL_MAY);
    expect(await statuses()).toEqual(["unknown"]);

    await runsUntil("2026-06-11");
    await run("2026-06-18T12:00:00Z", "partial");
    expect(await statuses()).toEqual(["unknown"]);

    await run("2026-06-18T13:00:00Z");
    expect(await statuses()).toEqual(["missing"]);
  });

  it("does not trust runs with unread days between them", async () => {
    await charge(UNTIL_MAY);
    await runsUntil("2026-05-20");
    await run("2026-06-18T12:00:00Z");

    expect(await statuses()).toEqual(["unknown"]);
  });

  it("does not trust a run that left this product behind", async () => {
    await charge(UNTIL_MAY);
    await runsUntil("2026-06-18");

    await sql`UPDATE products SET balance_as_of = ${new Date("2026-06-02T12:00:00Z")}`;
    expect(await statuses()).toEqual(["unknown"]);

    await sql`UPDATE products SET balance_as_of = NULL, is_active = false`;
    expect(await statuses()).toEqual(["unknown"]);
  });

  it("counts charges whose data is months behind, unless the product is closed", async () => {
    await charge(["2025-11-05", "2025-12-05", "2026-01-05"]);
    expect(await list(NOW)).toMatchObject({ charges: [], stale: 1 });

    await sql`UPDATE products SET is_active = false`;
    expect(await list(NOW)).toMatchObject({ charges: [], stale: 0 });
  });

  it("does not call an ended charge late data when the runs are recent", async () => {
    await charge(["2025-09-05", "2025-10-05", "2025-11-05"]);
    await runsUntil("2026-06-18");

    expect(await list(NOW)).toMatchObject({ charges: [], stale: 0 });
  });

  it("reads how far an imported file reaches", async () => {
    await charge(UNTIL_MAY, { source: "csv_import" });
    await runsUntil("2026-06-18");
    await charge(["2026-06-15"], { source: "manual", amount: 1000 });
    expect(await statuses()).toEqual(["unknown"]);

    await charge(["2026-06-15"], { source: "csv_import", amount: 1000 });
    expect(await statuses()).toEqual(["unknown"]);

    await charge(["2026-05-30", "2026-06-03", "2026-06-09"], { source: "csv_import", amount: 1000 });
    expect(await statuses()).toEqual(["missing"]);
  });

  it("takes a pending or hand-deleted row as an arrival, not one a scraper withdrew", async () => {
    await charge(UNTIL_MAY);
    await runsUntil("2026-06-18");
    await charge(["2026-06-05"], { deleted_at: NOW, deleted_by: "scraper" });
    expect(await statuses()).toEqual(["missing"]);

    await charge(["2026-06-05"], { deleted_at: NOW });
    expect(await statuses()).toEqual(["ok"]);

    await sql`DELETE FROM transactions WHERE deleted_at IS NOT NULL`;
    await charge(["2026-06-05"], { is_pending: true });
    expect(await statuses()).toEqual(["ok"]);
  });
});
