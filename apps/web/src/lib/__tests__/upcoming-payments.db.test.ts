import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { UpcomingPaymentsResponse } from "@/lib/upcoming-payments";

// GET /api/upcoming-payments against a real PostgreSQL, next to the product
// route behind each card's page: both must give the same figures. Runs only
// with TEST_DATABASE_URL naming a disposable server (`make test-db-up` starts
// one): the suite creates its own chanchito_test_* database, applies every
// migration with migrate.mjs, and drops it at the end. Provider rates are
// stubbed so nothing reaches the network.
//
// Every name, date and amount is synthetic (see the repo's personal data
// policy).

vi.mock("@/lib/rate-book", () => ({
  getRateBook: async () => ({ provider: { CLP: 1 }, overrides: [] }),
}));

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const MIGRATE = path.resolve(__dirname, "../../../../../packages/db-schema/migrate.mjs");

// 22:30 on 2026-11-01 in Santiago, already the 2nd in UTC.
const NOW = new Date("2026-11-02T01:30:00Z");

const STATEMENT = {
  kind: "credit_card",
  available: 2500000,
  statement_date: "2026-10-15",
  next_statement_date: "2026-11-15",
  payment_due_date: "2026-11-05",
  billed_amount: 1000000,
  minimum_payment: 100000,
};

describe.skipIf(!ADMIN_URL)("GET /api/upcoming-payments (real PostgreSQL)", () => {
  const dbName = `chanchito_test_${randomUUID().replace(/-/g, "")}`;
  let admin: ReturnType<typeof postgres>;
  let sql: ReturnType<typeof postgres>;
  let body: UpcomingPaymentsResponse;
  let productRoute: typeof import("@/app/api/institutions/[slug]/products/[product]/route");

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
    productRoute = await import("@/app/api/institutions/[slug]/products/[product]/route");
    const { GET } = await import("@/app/api/upcoming-payments/route");

    const [user] = await sql`INSERT INTO users (name) VALUES ('Usuario de prueba') RETURNING id`;
    const [inst] = await sql`
      INSERT INTO institutions (slug, name) VALUES ('banco-de-prueba', 'Banco de Prueba')
      RETURNING id`;
    const [account] = await sql`
      INSERT INTO accounts (user_id, institution_id) VALUES (${user.id}, ${inst.id})
      RETURNING id`;
    const addProduct = async (
      slug: string,
      {
        kind = "credit_card",
        currency = "CLP",
        metrics = STATEMENT as Record<string, string | number>,
        readAt = NOW,
        isActive = true,
      } = {}
    ) => {
      const attributes = kind === "credit_card" ? { kind, last4: "1234" } : { kind };
      const [row] = await sql`
        INSERT INTO products (account_id, kind, name, default_name, slug, currency,
          external_ref, attributes, metrics, current_balance, balance_as_of, is_active)
        VALUES (${account.id}, ${kind}, ${slug}, ${slug}, ${slug}, ${currency},
          ${slug}, ${sql.json(attributes)}, ${sql.json(metrics)}, 1000000, ${readAt}, ${isActive})
        RETURNING id`;
      return row.id as string;
    };

    const partial = await addProduct("abonada");
    await addProduct("dolares", {
      currency: "USD",
      metrics: { ...STATEMENT, payment_due_date: "2026-11-03", billed_amount: 1234.56 },
    });
    await addProduct("vencida", {
      metrics: { ...STATEMENT, payment_due_date: "2026-10-31" },
    });
    await addProduct("antigua", {
      metrics: { ...STATEMENT, payment_due_date: "2026-11-10" },
      readAt: new Date("2026-10-20T15:00:00Z"),
    });
    await addProduct("inactiva", { isActive: false });
    await addProduct("cuenta", {
      kind: "checking",
      metrics: { kind: "checking", available: 2500000 },
    });
    await sql`
      INSERT INTO transactions (product_id, description, amount, transaction_date,
        source, external_id, is_internal_transfer, deleted_at)
      VALUES
        (${partial}, 'PAGO DE PRUEBA', 100000, '2026-10-20', 'scraper', 'p-1', true, NULL),
        (${partial}, 'PAGO BORRADO', 500000, '2026-10-21', 'scraper', 'p-2', false, now()),
        (${partial}, 'PAGO ANTERIOR', 500000, '2026-10-10', 'scraper', 'p-3', false, NULL)`;

    // A credit the bank still lists as unbilled, whatever its date, and a
    // linked payment equal to a charge (not its reversal) both pay the card.
    const mixed = await addProduct("mixta");
    await sql`
      INSERT INTO transactions (product_id, description, amount, transaction_date,
        source, external_id, is_internal_transfer, billing_status)
      VALUES
        (${mixed}, 'ABONO DE PRUEBA', 50000, '2026-10-12', 'scraper', 'm-1', false, 'unbilled'),
        (${mixed}, 'COMPRA DE PRUEBA', -70000, '2026-10-20', 'scraper', 'm-2', false, 'unbilled'),
        (${mixed}, 'PAGO DE PRUEBA', 70000, '2026-10-21', 'scraper', 'm-3', true, 'unbilled')`;
    // A movement billed on a newer statement than the one in metrics.
    const closed = await addProduct("cerrada");
    await sql`
      INSERT INTO transactions (product_id, description, amount, transaction_date,
        source, external_id, billing_status, statement_date)
      VALUES (${closed}, 'COMPRA DE PRUEBA', -70000, '2026-10-20', 'scraper', 'c-1',
        'billed', '2026-10-30')`;
    // Past the page's cap: the 500th newest movement counts, the 501st does not.
    const long = await addProduct("larga");
    const cut = await addProduct("cortada");
    await sql`
      INSERT INTO transactions (product_id, description, amount, transaction_date,
        source, external_id)
      SELECT p, 'COMPRA DE PRUEBA', -1000, '2026-10-20'::date, 'scraper', 'l-' || n
      FROM unnest(${[long, cut]}::uuid[]) p, generate_series(1, 499) n
      UNION ALL
      SELECT p, 'COMPRA DE PRUEBA', -1000, '2026-10-20'::date, 'scraper', 'x-' || n
      FROM unnest(${[cut]}::uuid[]) p, generate_series(1, 2) n
      UNION ALL VALUES
        (${long}::uuid, 'PAGO DE PRUEBA', 100000, '2026-10-19'::date, 'scraper', 'l-500'),
        (${long}::uuid, 'PAGO DE PRUEBA', 200000, '2026-10-18'::date, 'scraper', 'l-501')`;
    // The last run read the balance but not the statement; only the first
    // card's recent readings had one.
    const bare = { kind: "credit_card", available: 2500000 };
    const missed = await addProduct("sin-estado", { metrics: bare });
    const never = await addProduct("nunca-informa", { metrics: bare });
    const longAgo = await addProduct("dejo-de-informar", { metrics: bare });
    await sql`
      INSERT INTO product_snapshots (product_id, balance, metrics, as_of, source)
      VALUES
        (${missed}, 1000000, ${sql.json(STATEMENT)}, '2026-10-16T15:00:00Z', 'scraper'),
        (${never}, 1000000, ${sql.json(bare)}, '2026-10-16T15:00:00Z', 'scraper'),
        (${longAgo}, 1000000, ${sql.json(STATEMENT)}, '2026-07-16T15:00:00Z', 'scraper')`;

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const res = await GET();
    expect(res.status).toBe(200);
    body = await res.json();
  });

  afterAll(async () => {
    vi.useRealTimers();
    await sql?.end();
    if (admin) {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await admin.end();
    }
  });

  it("lists the active credit cards by due date, on Santiago's day", () => {
    expect(body.asOf).toBe("2026-11-01");
    expect(
      body.payments.map((p) => [p.productSlug, p.status, p.daysUntilDue, p.amount, p.currency])
    ).toEqual([
      ["vencida", "overdue", -1, 1000000, "CLP"],
      ["dolares", "pending", 2, 1234.56, "USD"],
      ["abonada", "minimum_paid", 4, 900000, "CLP"],
      ["cortada", "pending", 4, 1000000, "CLP"],
      ["larga", "minimum_paid", 4, 900000, "CLP"],
      ["mixta", "minimum_paid", 4, 880000, "CLP"],
      ["antigua", "unknown", 9, null, "CLP"],
      ["cerrada", "unknown", null, null, "CLP"],
      ["sin-estado", "unknown", null, null, "CLP"],
    ]);
  });

  it("says why an amount is missing and when the movements were cut short", () => {
    const bySlug = (slug: string) =>
      body.payments.find((p) => p.productSlug === slug);
    expect(bySlug("cerrada")?.unknown).toEqual({
      reason: "statement_missing",
      closedOn: "2026-10-30",
    });
    expect(bySlug("sin-estado")?.unknown).toEqual({ reason: "not_reported" });
    expect(bySlug("cortada")?.estimated).toBe(true);
  });

  it.each(["vencida", "dolares", "abonada", "larga", "mixta"])(
    "gives the figures of the card's own page: %s",
    async (slug) => {
      const res = await productRoute.GET(
        new Request("https://dashboard.example/api"),
        { params: Promise.resolve({ slug: "banco-de-prueba", product: slug }) }
      );
      const { billing } = await res.json();
      const listed = body.payments.find((p) => p.productSlug === slug);
      expect(listed).toMatchObject({
        amount: billing.billedPending,
        estimated: billing.billedPendingEstimated,
        dueDate: billing.cycle.dueDate,
      });
    }
  );
});
