import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { NextRequest } from "next/server";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { detectColumns, splitCsvRows, toParsedRows } from "@/lib/csv-parse";

// The CSV import from file text to stored rows, against a real PostgreSQL:
// nothing is lost, importing again adds nothing, and V061's re-keyed rows are
// recognized by the route. Runs only with TEST_DATABASE_URL naming a
// disposable server (`make test-db-up` starts one): the suite creates its own
// chanchito_test_* database, applies every migration with migrate.mjs, and
// drops it at the end. Without the variable it is skipped.
//
// Every description, date and amount is synthetic.

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DB_SCHEMA = path.resolve(__dirname, "../../../../../packages/db-schema");

const THREE_ROWS = [
  "Fecha;Descripción;Monto",
  "05/03/2026;COMPRA SUPERMERCADO DEMO;-1.000.000",
  "05/03/2026;COMPRA FARMACIA DEMO;-999.999",
  "05/03/2026;COMPRA BENCINA DEMO;-2.500.000",
].join("\n");

/** The key the import stored before V061. */
function oldKey(date: string, description: string, amount: number): string {
  const raw = Buffer.from(`${date}|${description}|${amount}`);
  return `csv_${raw.toString("base64url").slice(0, 24)}`;
}

describe.skipIf(!ADMIN_URL)("CSV import (real PostgreSQL)", () => {
  const dbName = `chanchito_test_${randomUUID().replace(/-/g, "")}`;
  let admin: ReturnType<typeof postgres>;
  let sql: ReturnType<typeof postgres>;
  let route: typeof import("@/app/api/import/route");

  async function importCsv(text: string) {
    const [header, ...cells] = splitCsvRows(text);
    const rows = toParsedRows(cells, detectColumns(header));
    const response = await route.POST(
      new NextRequest("http://localhost:3000/api/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rows, institution: "banco-de-prueba" }),
      })
    );
    return response.json();
  }

  const visible = () =>
    sql`SELECT description FROM transactions WHERE deleted_at IS NULL ORDER BY description`.then(
      (rows) => rows.map((row) => row.description)
    );

  beforeAll(async () => {
    admin = postgres(ADMIN_URL as string, { max: 1 });
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const url = new URL(ADMIN_URL as string);
    url.pathname = `/${dbName}`;
    execFileSync(process.execPath, [path.join(DB_SCHEMA, "migrate.mjs")], {
      env: { ...process.env, DATABASE_URL: url.toString() },
      stdio: "ignore",
    });
    process.env.DATABASE_URL = url.toString();
    sql = postgres(url.toString(), { max: 1, onnotice: () => {} });
    route = await import("@/app/api/import/route");
  });

  beforeEach(async () => {
    await sql`TRUNCATE transactions CASCADE`;
  });

  afterAll(async () => {
    await sql?.end();
    if (admin) {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await admin.end();
    }
  });

  it("stores same-day rows whose descriptions start alike, once", async () => {
    await expect(importCsv(THREE_ROWS)).resolves.toEqual({
      imported: 3,
      duplicates: 0,
      skipped: 0,
      total: 3,
    });
    await expect(importCsv(THREE_ROWS)).resolves.toEqual({
      imported: 0,
      duplicates: 3,
      skipped: 0,
      total: 3,
    });
    await expect(visible()).resolves.toEqual([
      "COMPRA BENCINA DEMO",
      "COMPRA FARMACIA DEMO",
      "COMPRA SUPERMERCADO DEMO",
    ]);
  });

  it("keeps identical twins and adds nothing on the next import", async () => {
    const twins = `${THREE_ROWS}\n05/03/2026;COMPRA BENCINA DEMO;-2.500.000`;

    await expect(importCsv(twins)).resolves.toMatchObject({ imported: 4, duplicates: 0 });
    await expect(importCsv(twins)).resolves.toMatchObject({ imported: 0, duplicates: 4 });
  });

  it("does not bring back a deleted row or duplicate an edited one", async () => {
    await importCsv(THREE_ROWS);
    await sql`UPDATE transactions SET deleted_at = now()
              WHERE description = 'COMPRA FARMACIA DEMO'`;
    await sql`UPDATE transactions SET amount = -1000000, transaction_date = '2026-03-09'
              WHERE description = 'COMPRA BENCINA DEMO'`;

    await expect(importCsv(THREE_ROWS)).resolves.toMatchObject({ imported: 0, duplicates: 3 });
    await expect(visible()).resolves.toEqual([
      "COMPRA BENCINA DEMO",
      "COMPRA SUPERMERCADO DEMO",
    ]);
  });

  it("recovers the lost rows of an old import without duplicating the kept one", async () => {
    // The first import creates the product; its rows are replaced by the one
    // the old key would have kept.
    await importCsv(THREE_ROWS);
    await sql`DELETE FROM transactions WHERE description <> 'COMPRA SUPERMERCADO DEMO'`;
    await sql`UPDATE transactions
              SET external_id = ${oldKey("2026-03-05", "COMPRA SUPERMERCADO DEMO", -1_000_000)}`;
    await sql.unsafe(
      await readFile(
        path.join(DB_SCHEMA, "migrations/V061__csv_import_full_hash_keys.sql"),
        "utf-8"
      )
    );

    await expect(importCsv(THREE_ROWS)).resolves.toMatchObject({ imported: 2, duplicates: 1 });
    await expect(visible()).resolves.toHaveLength(3);
  });
});
