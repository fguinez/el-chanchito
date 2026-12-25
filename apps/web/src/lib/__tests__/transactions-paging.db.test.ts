import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { fetchTransactionRows, type TransactionPosition } from "@/lib/transactions-page";

// Paging GET /api/transactions against a real PostgreSQL, where the order of
// same-day rows and the cursor's row comparison actually run. Runs only with
// TEST_DATABASE_URL naming a disposable server (`make test-db-up` starts one):
// the suite creates its own chanchito_test_* database, applies every migration
// with migrate.mjs, and drops it at the end. Without the variable it is
// skipped. Every name and amount is synthetic.

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const MIGRATE = path.resolve(__dirname, "../../../../../packages/db-schema/migrate.mjs");
const ROWS = 621;

describe.skipIf(!ADMIN_URL)("transaction paging (real PostgreSQL)", () => {
  const dbName = `chanchito_test_${randomUUID().replace(/-/g, "")}`;
  let admin: ReturnType<typeof postgres>;
  let sql: ReturnType<typeof postgres>;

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
    // 500 rows share one day, the rest spread over nine. A third share one
    // created_at, a third are microseconds apart (the JSON only carries
    // milliseconds) and a third are seconds apart.
    await sql`
      INSERT INTO transactions (product_id, description, amount, transaction_date,
        source, created_at)
      SELECT ${product.id}, 'MOVIMIENTO DE PRUEBA', -1000,
        DATE '2026-01-10' + CASE WHEN n <= 500 THEN 0 ELSE n % 9 - 4 END, 'test',
        TIMESTAMPTZ '2026-01-20 12:00:00Z' + n * CASE n % 3
          WHEN 0 THEN INTERVAL '0' WHEN 1 THEN INTERVAL '7 microseconds'
          ELSE INTERVAL '1 second' END
      FROM generate_series(1, ${ROWS}) n`;

    const { GET } = await import("@/app/api/transactions/route");
    vi.stubGlobal("fetch", (path: string) =>
      GET(new NextRequest(new URL(path, "https://dashboard.example")))
    );
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    await sql?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  });

  it.each([50, 499, 500, 1000])(
    "reaches every row once, newest first, %d at a time",
    async (count) => {
      const seen: TransactionPosition[] = [];
      let hasMore = true;
      while (hasMore) {
        const page = await fetchTransactionRows("from=2026-01-01", {
          after: seen.at(-1) ?? null,
          count,
        });
        seen.push(...page.rows);
        hasMore = page.hasMore;
      }

      const stored = await sql`
        SELECT id FROM transactions
        ORDER BY transaction_date DESC,
          date_trunc('milliseconds', created_at) DESC, id DESC`;
      expect(seen.map((r) => r.id)).toEqual(stored.map((r) => r.id));
      expect(new Set(seen.map((r) => r.id)).size).toBe(ROWS);
    }
  );
});
