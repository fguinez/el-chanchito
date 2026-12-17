import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SQL } from "drizzle-orm";

// Fake db: every select gets its own chain whose terminal step (`.limit()`,
// or awaiting the chain itself as the exchange_rates read does) resolves to
// the next queued rows, in query order (an Error rejects instead). Each chain
// records its table, where clause and limit. No Postgres needed.
const queuedRows: (unknown[] | Error)[] = [];
const queries: { table: unknown; where: unknown; limit: number | null }[] = [];

vi.mock("@/lib/db", () => {
  const next = () => {
    const rows = queuedRows.shift() ?? [];
    return rows instanceof Error ? Promise.reject(rows) : Promise.resolve(rows);
  };
  const makeChain = () => {
    const query = { table: null as unknown, where: null as unknown, limit: null as number | null };
    queries.push(query);
    const chain: Record<string, unknown> = {};
    for (const step of ["innerJoin", "orderBy"]) {
      chain[step] = () => chain;
    }
    chain.from = (table: unknown) => {
      query.table = table;
      return chain;
    };
    chain.where = (where: unknown) => {
      query.where = where;
      return chain;
    };
    chain.limit = (n: number) => {
      query.limit = n;
      return next();
    };
    chain.then = (
      resolve: (rows: unknown[]) => unknown,
      reject: (error: unknown) => unknown
    ) => next().then(resolve, reject);
    return chain;
  };
  return { db: { select: () => makeChain() } };
});

// Provider rates without the network.
vi.mock("@/lib/rates", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rates")>()),
  getClpRates: async () => ({ CLP: 1, USD: 900 }),
}));

const { PgDialect } = await import("drizzle-orm/pg-core");
const { exchangeRateObservations } = await import("@/lib/db/schema");
const { INSTITUTION_FX_MAX_DAYS } = await import("@/lib/institution-fx-history");
const { GET } = await import(
  "@/app/api/institutions/[slug]/products/[product]/route"
);

// Synthetic fixtures only: fake ids and slugs, USD 1.234,56, fake rates.
const INSTITUTION_ID = "00000000-0000-4000-8000-0000000000f1";
const PRODUCT_ID = "00000000-0000-4000-8000-0000000000f2";

function productRow(overrides: Record<string, unknown> = {}) {
  return {
    institutionId: INSTITUTION_ID,
    institutionSlug: "banco-prueba",
    institutionName: "Banco de Prueba",
    institutionKind: "bank",
    institutionCountry: "CL",
    institutionUrl: null,
    accountId: "00000000-0000-4000-8000-0000000000f3",
    accountName: "Personal",
    productId: PRODUCT_ID,
    parentProductId: null,
    kind: "credit_card",
    productName: "Tarjeta de prueba",
    productSlug: "tarjeta-usd",
    currency: "USD",
    currentBalance: "1234.56",
    balanceAsOf: new Date("2026-07-10T15:00:00Z"),
    externalRef: null,
    attributes: {},
    metrics: null,
    isActive: true,
    ...overrides,
  };
}

function rateRow(overrides: Record<string, unknown> = {}) {
  return {
    institutionId: INSTITUTION_ID,
    institutionSlug: "banco-prueba",
    productId: PRODUCT_ID,
    currency: "USD",
    rate: "999.99000000",
    source: "Fuente de prueba",
    reportedAsOf: "2026-07-10",
    observedAt: new Date("2026-07-10T15:00:00Z"),
    ...overrides,
  };
}

/** Queues the route's reads in order: product, snapshots, transactions, the
 *  rate book's exchange_rates and, when the rate is an override, its
 *  exchange_rate_observations (newest first). */
function queue(product: unknown, rates: unknown[], observations?: unknown[] | Error) {
  const snapshots = [
    { balance: "1234.56", metrics: {}, asOf: new Date("2026-07-10T15:00:00Z") },
  ];
  queuedRows.push([product], snapshots, [], rates);
  if (observations) queuedRows.push(observations);
}

function observationRow(observedOn: string, rate: string, source = "Fuente de prueba") {
  return { observedOn, rate, source };
}

function call() {
  return GET(
    new Request(
      "https://dashboard.example/api/institutions/banco-prueba/products/tarjeta-usd"
    ),
    {
      params: Promise.resolve({ slug: "banco-prueba", product: "tarjeta-usd" }),
    }
  );
}

/** The exchange_rate_observations read, rendered to SQL; undefined if none ran. */
function historyQuery() {
  const query = queries.find((q) => q.table === exchangeRateObservations);
  if (!query) return undefined;
  const { sql, params } = new PgDialect().sqlToQuery(query.where as SQL);
  return { sql, params, limit: query.limit };
}

beforeEach(() => {
  queuedRows.length = 0;
  queries.length = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-07-11T16:00:00Z"));
  return () => vi.useRealTimers();
});

describe("GET /api/institutions/[slug]/products/[product] exchange rate", () => {
  it("converts with the product rate and reports it, stale after its day", async () => {
    queue(productRow(), [rateRow()], []);
    const body = await (await call()).json();

    expect(body.product.currentBalanceClp).toBeCloseTo(1234.56 * 999.99);
    expect(body.history[0].balanceClp).toBeCloseTo(1234.56 * 999.99);
    expect(body.product.exchangeRate).toEqual({
      currency: "USD",
      rate: 999.99,
      scope: "product",
      source: "Fuente de prueba",
      observedAt: "2026-07-10T15:00:00.000Z",
      reportedAsOf: "2026-07-10",
      stale: true,
    });
  });

  it("falls back to the provider rate when the institution has none", async () => {
    queue(productRow(), []);
    const body = await (await call()).json();

    expect(body.product.currentBalanceClp).toBeCloseTo(1234.56 * 900);
    expect(body.product.exchangeRate).toMatchObject({
      scope: "provider",
      rate: 900,
      stale: false,
    });
  });

  it("has no exchange rate for a CLP product", async () => {
    queue(productRow({ currency: "CLP", currentBalance: "2500000" }), [
      rateRow(),
    ]);
    const body = await (await call()).json();

    expect(body.product.currentBalanceClp).toBe(2500000);
    expect(body.product.exchangeRate).toBeNull();
    expect(body.exchangeRateHistory).toBeNull();
  });
});

describe("GET /api/institutions/[slug]/products/[product] exchange rate history", () => {
  it("returns the product scope's observations oldest first, latest source", async () => {
    queue(
      productRow(),
      [rateRow({ productId: null }), rateRow()],
      [
        observationRow("2026-07-10", "1001.50000000"),
        observationRow("2026-07-09", "1000.00000000", "Fuente anterior"),
        observationRow("2026-07-08", "999.99000000", "Fuente anterior"),
      ]
    );
    const body = await (await call()).json();

    const query = historyQuery();
    expect(query?.limit).toBe(INSTITUTION_FX_MAX_DAYS);
    expect(query?.sql).toMatch(/"product_id" = \$\d/);
    expect(query?.params).toEqual(
      expect.arrayContaining([INSTITUTION_ID, PRODUCT_ID, "USD", "CLP"])
    );
    expect(body.exchangeRateHistory).toEqual({
      scope: "product",
      base: "USD",
      quote: "CLP",
      source: "Fuente de prueba",
      points: [
        { date: "2026-07-08", rate: 999.99 },
        { date: "2026-07-09", rate: 1000 },
        { date: "2026-07-10", rate: 1001.5 },
      ],
    });
  });

  it("uses the institution scope when the product has no rate of its own", async () => {
    queue(
      productRow(),
      [rateRow({ productId: null })],
      [observationRow("2026-07-10", "999.99000000")]
    );
    const body = await (await call()).json();

    const query = historyQuery();
    expect(query?.limit).toBe(INSTITUTION_FX_MAX_DAYS);
    expect(query?.sql).toMatch(/"product_id" is null/);
    expect(query?.params).not.toContain(PRODUCT_ID);
    expect(body.exchangeRateHistory).toMatchObject({
      scope: "institution",
      points: [{ date: "2026-07-10", rate: 999.99 }],
    });
  });

  it("is null when the scope has no observations", async () => {
    queue(productRow(), [rateRow()], []);
    const body = await (await call()).json();

    expect(body.exchangeRateHistory).toBeNull();
  });

  it("is null with a provider rate, without reading observations", async () => {
    queue(productRow(), []);
    queuedRows.push([observationRow("2026-07-10", "999.99000000")]);
    const body = await (await call()).json();

    expect(body.product.exchangeRate.scope).toBe("provider");
    expect(body.exchangeRateHistory).toBeNull();
    expect(queuedRows).toHaveLength(1);
    expect(historyQuery()).toBeUndefined();
  });

  it("is null while the observations table is missing, and the rest still loads", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const missingTable = Object.assign(new Error("synthetic wrapper"), {
      cause: Object.assign(new Error("relation does not exist"), { code: "42P01" }),
    });
    queue(productRow(), [rateRow()], missingTable);
    const response = await call();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.exchangeRateHistory).toBeNull();
    expect(body.product.exchangeRate).toMatchObject({ scope: "product", rate: 999.99 });
    expect(body.history).toHaveLength(1);
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("lets any other observations read failure propagate", async () => {
    queue(productRow(), [rateRow()], new Error("synthetic read failure"));

    await expect(call()).rejects.toThrow("synthetic read failure");
  });
});
