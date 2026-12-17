import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { TRANSACTION_NOTES_MAX_LENGTH } from "@/lib/transactions";
import {
  newestTransactionsFirst,
  PRODUCT_TRANSACTIONS_LIMIT,
} from "@/lib/db/transactions";

// Where conditions recorded off the select chain, newest query first unused:
// index 0 is the first `.where()` of the request (the detail/lookup query).
const selectWheres: unknown[] = [];
const updateWheres: unknown[] = [];
// The other recorded steps of the select chain, in call order.
const selectOrderBys: unknown[][] = [];
const selectLimits: unknown[] = [];

/** The SQL text of a recorded `where`, for asserting a filter is applied. */
function whereSql(index: number): string {
  return new PgDialect().sqlToQuery(selectWheres[index] as SQL).sql;
}
function updateWhereSql(index: number): string {
  return new PgDialect().sqlToQuery(updateWheres[index] as SQL).sql;
}

// Fake db: every query-builder step returns the same chain, and the final
// `.limit()` resolves to whatever rows the test queued (or rejects with a
// queued Error). No Postgres needed.
const queuedRows: (unknown[] | Error)[] = [];
const selectMock = vi.fn();
const setMock = vi.fn();
const deleteMock = vi.fn();
const executeMock = vi.fn();

function shiftRows() {
  const next = queuedRows.shift() ?? [];
  return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
}

vi.mock("@/lib/db", () => {
  const chain: Record<string, unknown> = {};
  for (const step of ["from", "innerJoin", "leftJoin"]) {
    chain[step] = () => chain;
  }
  chain.where = (condition: unknown) => {
    selectWheres.push(condition);
    return chain;
  };
  chain.orderBy = (...columns: unknown[]) => {
    selectOrderBys.push(columns);
    return chain;
  };
  chain.limit = (count: unknown) => {
    selectLimits.push(count);
    return shiftRows();
  };
  // PATCH: update(table).set(values).where(...) either `.returning(...)` (the
  // location-only reply) or is awaited directly; both resolve to queued rows.
  const updateChain: Record<string, unknown> = {
    set: (values: unknown) => {
      setMock(values);
      return updateChain;
    },
    where: (condition: unknown) => {
      updateWheres.push(condition);
      return updateChain;
    },
    returning: () => shiftRows(),
    // Awaiting the chain without `.returning()` resolves like a write.
    then: (onFulfilled: (value: unknown) => unknown) =>
      shiftRows().then(onFulfilled),
  };
  // DELETE hard path: delete(table).where(...) is awaited directly.
  const deleteChain: Record<string, unknown> = {
    where: (...args: unknown[]) => {
      deleteMock(...args);
      return shiftRows();
    },
  };
  const fakeDb: Record<string, unknown> = {
    select: (...args: unknown[]) => {
      selectMock(...args);
      return chain;
    },
    update: () => updateChain,
    delete: () => deleteChain,
    // recompute_automations after a matched-field edit; no rows to queue.
    execute: (query: unknown) => {
      executeMock(query);
      return Promise.resolve([{ changed: 0 }]);
    },
  };
  // PATCH writes inside db.transaction; the callback gets the same fake.
  fakeDb.transaction = (fn: (tx: unknown) => unknown) => fn(fakeDb);
  return { db: fakeDb };
});

const { GET, PATCH, DELETE } = await import(
  "@/app/api/transactions/[id]/route"
);

// Synthetic fixtures only: fake ids, descriptions and amounts.
const TXN_ID = "00000000-0000-4000-8000-000000000001";
const PRODUCT_ID = "00000000-0000-4000-8000-000000000002";
const INSTITUTION_ID = "00000000-0000-4000-8000-000000000003";
const CATEGORY_ID = "00000000-0000-4000-8000-000000000004";

function joinedRow(overrides: Record<string, unknown> = {}) {
  return {
    id: TXN_ID,
    productId: PRODUCT_ID,
    categoryId: CATEGORY_ID,
    description: "Compra de prueba",
    customDescription: null,
    displayDescription: "Compra de prueba",
    amount: -999999,
    transactionDate: "2026-01-15",
    accountingDate: "2026-01-16",
    scheduledMonth: "2026-01-01",
    source: "synthetic",
    externalId: "SYNTH-0001",
    isInternalTransfer: false,
    isManuallyCategorized: true,
    notes: "Nota de prueba",
    locationName: null,
    locationCity: null,
    locationCountry: null,
    locationLatitude: null,
    locationLongitude: null,
    locationIsManual: false,
    createdAt: new Date("2026-01-15T12:00:00.000Z"),
    updatedAt: new Date("2026-01-16T12:00:00.000Z"),
    productName: "Cuenta de prueba",
    productKind: "checking",
    productSlug: "cuenta-prueba",
    productCurrency: "CLP",
    institutionId: INSTITUTION_ID,
    institutionName: "Banco de Prueba",
    institutionSlug: "banco-prueba",
    categoryName: "Categoría de prueba",
    billingStatus: null,
    statementDate: null,
    merchantCategoryCode: null,
    merchantCategoryLabel: null,
    assignedMerchantCategoryCode: null,
    assignedMerchantCategoryLabel: null,
    assignedMerchantCategoryIsManual: false,
    assignedMerchantCategoryAutomationId: null,
    assignedMerchantCategoryAutomationName: null,
    isPending: false,
    productAttributes: { kind: "checking" },
    productMetrics: null,
    ...overrides,
  };
}

function call(id: string) {
  return GET(new Request(`https://dashboard.example/api/transactions/${id}`), {
    params: Promise.resolve({ id }),
  });
}

beforeEach(() => {
  queuedRows.length = 0;
  selectWheres.length = 0;
  updateWheres.length = 0;
  selectOrderBys.length = 0;
  selectLimits.length = 0;
  selectMock.mockReset();
  setMock.mockReset();
  deleteMock.mockReset();
  executeMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /api/transactions/[id]", () => {
  it.each(["not-a-uuid", "00000000-0000-4000-8000-00000000000", "1234"])(
    "rejects malformed id %s with 400 before querying",
    async (id) => {
      const res = await call(id);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: expect.any(String),
        field: "id",
      });
      expect(selectMock).not.toHaveBeenCalled();
    }
  );

  it("accepts non-RFC (seeded) guids and uppercase hex", async () => {
    queuedRows.push([], []);
    expect((await call("00000000-0000-0000-0000-000000000000")).status).toBe(404);
    expect((await call("ABCDEF00-0000-0000-0000-00000000000A")).status).toBe(404);
  });

  it("returns 404 for an unknown id", async () => {
    queuedRows.push([]);
    const res = await call(TXN_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: expect.any(String) });
    expect(selectMock).toHaveBeenCalledOnce();
  });

  it("returns the full row with product, institution and category", async () => {
    queuedRows.push([joinedRow()]);
    const res = await call(TXN_ID);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: TXN_ID,
      productId: PRODUCT_ID,
      categoryId: CATEGORY_ID,
      description: "Compra de prueba",
      customDescription: null,
      displayDescription: "Compra de prueba",
      amount: -999999,
      transactionDate: "2026-01-15",
      accountingDate: "2026-01-16",
      scheduledMonth: "2026-01-01",
      source: "synthetic",
      externalId: "SYNTH-0001",
      isInternalTransfer: false,
      isManuallyCategorized: true,
      notes: "Nota de prueba",
      location: null,
      locationIsManual: false,
      createdAt: "2026-01-15T12:00:00.000Z",
      updatedAt: "2026-01-16T12:00:00.000Z",
      product: {
        id: PRODUCT_ID,
        name: "Cuenta de prueba",
        kind: "checking",
        slug: "cuenta-prueba",
        currency: "CLP",
      },
      institution: {
        id: INSTITUTION_ID,
        name: "Banco de Prueba",
        slug: "banco-prueba",
      },
      category: { id: CATEGORY_ID, name: "Categoría de prueba", parentName: null },
      transfer: null,
      billing: null,
      merchantCategoryCode: null,
      merchantCategoryLabel: null,
      assignedMerchantCategoryCode: null,
      assignedMerchantCategoryLabel: null,
      assignedMerchantCategoryIsManual: false,
      assignedMerchantCategoryAutomation: null,
      isPending: false,
    });
    // Only a credit card movement reads its card's other movements.
    expect(selectMock).toHaveBeenCalledTimes(2);
  });

  it("returns the merchant category, its label and the pending flag", async () => {
    queuedRows.push([
      joinedRow({
        merchantCategoryCode: "5812",
        merchantCategoryLabel: "Restaurantes",
        isPending: true,
      }),
    ]);
    const res = await call(TXN_ID);
    expect(await res.json()).toMatchObject({
      merchantCategoryCode: "5812",
      merchantCategoryLabel: "Restaurantes",
      isPending: true,
    });
    // The label comes from SQL, so the network ranges resolve there too.
    const columns = selectMock.mock.calls[0][0] as Record<string, unknown>;
    const label = new PgDialect().sqlToQuery(columns.merchantCategoryLabel as SQL).sql;
    expect(label).toContain("merchant_category_label(");
  });

  it("returns the assigned rubro and the automation that set it", async () => {
    const AUTOMATION_ID = "00000000-0000-4000-8000-000000000006";
    queuedRows.push([
      joinedRow({
        assignedMerchantCategoryCode: "5411",
        assignedMerchantCategoryLabel: "Supermercados",
        assignedMerchantCategoryAutomationId: AUTOMATION_ID,
        assignedMerchantCategoryAutomationName: "Rubro de prueba",
      }),
    ]);

    const body = await (await call(TXN_ID)).json();

    expect(body).toMatchObject({
      merchantCategoryCode: null,
      assignedMerchantCategoryCode: "5411",
      assignedMerchantCategoryLabel: "Supermercados",
      assignedMerchantCategoryIsManual: false,
      assignedMerchantCategoryAutomation: { id: AUTOMATION_ID, name: "Rubro de prueba" },
    });
  });

  it("keeps a deleted automation's id with no name", async () => {
    const AUTOMATION_ID = "00000000-0000-4000-8000-000000000006";
    queuedRows.push([
      joinedRow({
        merchantCategoryCode: "5812",
        assignedMerchantCategoryCode: "5411",
        assignedMerchantCategoryAutomationId: AUTOMATION_ID,
      }),
    ]);

    const body = await (await call(TXN_ID)).json();

    expect(body.assignedMerchantCategoryAutomation).toEqual({ id: AUTOMATION_ID, name: null });
  });

  it("returns the internal transfer that links the row", async () => {
    const TRANSFER_ID = "00000000-0000-4000-8000-000000000005";
    queuedRows.push(
      [joinedRow({ isInternalTransfer: true })],
      [
        {
          id: TRANSFER_ID,
          description: "Traspaso de prueba",
          amount: 999999,
          transferDate: "2026-01-14",
          status: "resolved",
          fromTransactionId: TXN_ID,
        },
      ]
    );
    const res = await call(TXN_ID);
    expect(res.status).toBe(200);
    expect((await res.json()).transfer).toEqual({
      id: TRANSFER_ID,
      description: "Traspaso de prueba",
      amount: 999999,
      transferDate: "2026-01-14",
      status: "resolved",
      side: "from",
    });
  });

  it("returns category null when the transaction is uncategorized", async () => {
    queuedRows.push([
      joinedRow({
        categoryId: null,
        categoryName: null,
        accountingDate: null,
        externalId: null,
        notes: null,
        isManuallyCategorized: false,
      }),
    ]);
    const res = await call(TXN_ID);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.category).toBeNull();
    expect(body.categoryId).toBeNull();
    expect(body.accountingDate).toBeNull();
    expect(body.externalId).toBeNull();
    expect(body.notes).toBeNull();
  });

  it("returns 500 with a generic error when the query fails", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    queuedRows.push(new Error("synthetic connection failure"));
    const res = await call(TXN_ID);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error" });
    expect(consoleError).toHaveBeenCalledOnce();
  });
});

describe("GET /api/transactions/[id] billing", () => {
  // A credit card ending in 1234 whose metrics carry no statement and whose
  // attributes no billing day: only the statement dates of its listed
  // movements tell its cycle.
  const CARD = {
    productKind: "credit_card",
    productName: "Tarjeta de prueba",
    productSlug: "tarjeta-prueba",
    productAttributes: { kind: "credit_card", last4: "1234", due_day: 5 },
    productMetrics: { kind: "credit_card", available: 2500000 },
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-31T15:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns the bank's billed status with its statement date", async () => {
    queuedRows.push(
      [
        joinedRow({
          ...CARD,
          transactionDate: "2026-10-10",
          billingStatus: "billed",
          statementDate: "2026-10-15",
        }),
      ],
      [],
      [{ statementDate: "2026-10-15" }]
    );
    const body = await (await call(TXN_ID)).json();
    expect(body.billing).toEqual({
      status: "billed",
      estimated: false,
      statementDate: "2026-10-15",
    });
  });

  it("derives a status from the card's listed movements, as the list does", async () => {
    queuedRows.push(
      [joinedRow({ ...CARD, transactionDate: "2026-10-12" })],
      [],
      [
        { statementDate: null },
        { statementDate: "2026-10-15" },
        { statementDate: "2026-09-15" },
      ]
    );
    const body = await (await call(TXN_ID)).json();
    expect(body.billing).toEqual({
      status: "billed",
      estimated: true,
      statementDate: null,
    });

    // The rows the product route lists: the card's visible movements, newest
    // first, as many as it shows.
    expect(selectMock).toHaveBeenCalledTimes(3);
    expect(selectLimits.at(-1)).toBe(PRODUCT_TRANSACTIONS_LIMIT);
    expect(selectOrderBys.at(-1)).toEqual(newestTransactionsFirst);
    const where = new PgDialect().sqlToQuery(selectWheres.at(-1) as SQL);
    expect(where.sql.toLowerCase()).toContain("deleted_at");
    expect(where.params).toEqual([PRODUCT_ID]);
  });

  it("has no status with neither a reported status nor a cycle", async () => {
    queuedRows.push(
      [joinedRow({ ...CARD, transactionDate: "2026-10-12" })],
      [],
      [{ statementDate: null }]
    );
    expect((await (await call(TXN_ID)).json()).billing).toBeNull();
  });
});

describe("GET /api/transactions/[id] location", () => {
  it("returns the stored location fields (synthetic place)", async () => {
    queuedRows.push([
      joinedRow({
        locationName: "Tienda Ficticia",
        locationCity: "Ciudad Ficticia",
        locationCountry: "XX",
        locationLatitude: -33,
        locationLongitude: -70,
        locationIsManual: true,
      }),
    ]);
    const body = await (await call(TXN_ID)).json();
    expect(body.location).toEqual({
      name: "Tienda Ficticia",
      city: "Ciudad Ficticia",
      country: "XX",
      latitude: -33,
      longitude: -70,
    });
    expect(body.locationIsManual).toBe(true);
  });

  it("returns a partial location with the other fields null", async () => {
    queuedRows.push([joinedRow({ locationCity: "Ciudad Ficticia" })]);
    const body = await (await call(TXN_ID)).json();
    expect(body.location).toEqual({
      name: null,
      city: "Ciudad Ficticia",
      country: null,
      latitude: null,
      longitude: null,
    });
  });
});

function patch(id: string, body: unknown) {
  return PATCH(
    new Request(`https://dashboard.example/api/transactions/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }) as never,
    { params: Promise.resolve({ id }) }
  );
}

describe("PATCH /api/transactions/[id]", () => {
  it("rejects a malformed id before writing", async () => {
    const res = await patch("not-a-uuid", { location: null });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: expect.any(String), field: "id" });
    expect(setMock).not.toHaveBeenCalled();
  });

  it.each([
    ["invalid JSON", "{", undefined],
    ["a non-object body", [1], undefined],
    ["an empty body", {}, undefined],
    ["a blank description", { description: "   " }, "description"],
    ["a blank customDescription", { customDescription: "   " }, "customDescription"],
    ["a non-string customDescription", { customDescription: 123 }, "customDescription"],
    ["a malformed categoryId", { categoryId: "nope" }, "categoryId"],
    ["a malformed productId", { productId: "nope" }, "productId"],
    ["a non-string note", { notes: 7 }, "notes"],
    ["a non-object location", { location: "Ciudad Ficticia" }, "location"],
    ["an unknown location key", { location: { street: "x" } }, "location.street"],
    ["a non-string city", { location: { city: 7 } }, "location.city"],
    ["an overlong name", { location: { name: "x".repeat(201) } }, "location.name"],
    ["a latitude out of range", { location: { latitude: 90.5, longitude: 0 } }, "location.latitude"],
    ["a longitude out of range", { location: { latitude: 0, longitude: -181 } }, "location.longitude"],
    ["a string coordinate", { location: { latitude: "-33", longitude: -70 } }, "location.latitude"],
    ["a latitude alone", { location: { latitude: -33 } }, "location.longitude"],
    ["a longitude alone", { location: { longitude: -70 } }, "location.latitude"],
    ["a 3-digit rubro", { assignedMerchantCategoryCode: "581" }, "assignedMerchantCategoryCode"],
    ["a numeric rubro", { assignedMerchantCategoryCode: 5812 }, "assignedMerchantCategoryCode"],
  ])("rejects %s with 400", async (_name, body, field) => {
    const res = await patch(TXN_ID, body);
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toEqual(expect.any(String));
    expect(json.field).toBe(field);
    expect(setMock).not.toHaveBeenCalled();
  });

  it("stores a trimmed location and marks it manual", async () => {
    queuedRows.push([{ id: TXN_ID }]);
    const res = await patch(TXN_ID, {
      location: {
        name: "  Tienda Ficticia ",
        city: "Ciudad Ficticia",
        country: " ",
        latitude: -33.0000004,
        longitude: -70,
      },
    });
    expect(res.status).toBe(200);
    const location = {
      name: "Tienda Ficticia",
      city: "Ciudad Ficticia",
      country: null,
      latitude: -33,
      longitude: -70,
    };
    expect(await res.json()).toEqual({ location, locationIsManual: true });
    expect(setMock).toHaveBeenCalledWith({
      locationName: "Tienda Ficticia",
      locationCity: "Ciudad Ficticia",
      locationCountry: null,
      locationLatitude: -33,
      locationLongitude: -70,
      locationIsManual: true,
      updatedAt: expect.any(Date),
    });
  });

  it("clears the location with null, still marking it manual", async () => {
    queuedRows.push([{ id: TXN_ID }]);
    const res = await patch(TXN_ID, { location: null });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ location: null, locationIsManual: true });
    expect(setMock).toHaveBeenCalledWith(
      expect.objectContaining({
        locationName: null,
        locationLatitude: null,
        locationIsManual: true,
      })
    );
  });

  it("treats an all-blank location as a clear", async () => {
    queuedRows.push([{ id: TXN_ID }]);
    const res = await patch(TXN_ID, { location: { city: " ", name: "" } });
    expect(await res.json()).toEqual({ location: null, locationIsManual: true });
  });

  it("returns 404 for an unknown id", async () => {
    queuedRows.push([]);
    const res = await patch(TXN_ID, { location: { city: "Ciudad Ficticia" } });
    expect(res.status).toBe(404);
  });

  it("returns 500 when the update fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    queuedRows.push(new Error("synthetic connection failure"));
    const res = await patch(TXN_ID, { location: null });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error" });
  });
});

describe("GET /api/transactions/[id] excludes soft-deleted rows", () => {
  it("filters deleted_at IS NULL in the detail lookup", async () => {
    queuedRows.push([]); // a deleted (or missing) row returns nothing
    const res = await call(TXN_ID);
    expect(res.status).toBe(404);
    const sql = whereSql(0).toLowerCase();
    expect(sql).toContain("deleted_at");
    expect(sql).toContain("is null");
  });
});

describe("PATCH /api/transactions/[id] field edits", () => {
  it("redirects a scraped row's description edit to the custom override", async () => {
    // preload externalId, update.returning, then the detail + link reads.
    queuedRows.push(
      [{ externalId: "SYNTH-0001" }],
      [{ id: TXN_ID }],
      [joinedRow({ customDescription: "Nueva", displayDescription: "Nueva" })],
      []
    );
    const res = await patch(TXN_ID, { description: "  Nueva  " });
    expect(res.status).toBe(200);
    const body = await res.json();
    // The scraped text stays immutable; the display resolves to the override.
    expect(body.description).toBe("Compra de prueba");
    expect(body.customDescription).toBe("Nueva");
    expect(body.displayDescription).toBe("Nueva");
    expect(body.id).toBe(TXN_ID);
    expect(setMock).toHaveBeenCalledWith({
      customDescription: "Nueva",
      updatedAt: expect.any(Date),
    });
    // The update itself is guarded against editing a soft-deleted row.
    const sql = updateWhereSql(0).toLowerCase();
    expect(sql).toContain("deleted_at");
    expect(sql).toContain("is null");
  });

  it("writes description directly on a manual row (no external id)", async () => {
    // preload externalId (null => manual), update.returning, detail, link.
    queuedRows.push(
      [{ externalId: null }],
      [{ id: TXN_ID }],
      [joinedRow({ externalId: null, description: "Nueva" })],
      []
    );
    const res = await patch(TXN_ID, { description: "  Nueva  " });
    expect(res.status).toBe(200);
    expect(setMock).toHaveBeenCalledWith({
      description: "Nueva",
      updatedAt: expect.any(Date),
    });
    // The original description changed, so automations are re-applied.
    expect(executeMock).toHaveBeenCalledTimes(1);
    const recomputeSql = new PgDialect().sqlToQuery(executeMock.mock.calls[0][0] as SQL);
    expect(recomputeSql.sql).toContain("recompute_automations");
    expect(recomputeSql.params).toEqual([`{${TXN_ID}}`]);
  });

  it("sets the custom override from customDescription on a scraped row", async () => {
    queuedRows.push(
      [{ externalId: "SYNTH-0001" }],
      [{ id: TXN_ID }],
      [joinedRow({ customDescription: "Mi alias", displayDescription: "Mi alias" })],
      []
    );
    const res = await patch(TXN_ID, { customDescription: "Mi alias" });
    expect(res.status).toBe(200);
    // The override is display-only: automations match the original text.
    expect(executeMock).not.toHaveBeenCalled();
    expect(setMock).toHaveBeenCalledWith({
      customDescription: "Mi alias",
      updatedAt: expect.any(Date),
    });
  });

  it("clears the custom override with customDescription null", async () => {
    queuedRows.push(
      [{ externalId: "SYNTH-0001" }],
      [{ id: TXN_ID }],
      [joinedRow()],
      []
    );
    const res = await patch(TXN_ID, { customDescription: null });
    expect(res.status).toBe(200);
    expect(setMock).toHaveBeenCalledWith({
      customDescription: null,
      updatedAt: expect.any(Date),
    });
  });

  it("does not preload external id for a non-description edit", async () => {
    // Only loadTransactionDetail's two reads; no preload select for an amount.
    queuedRows.push([{ id: TXN_ID }], [joinedRow()], []);
    const res = await patch(TXN_ID, { amount: 2500000 });
    expect(res.status).toBe(200);
    expect(selectMock).toHaveBeenCalledTimes(2);
  });

  it("edits amount, date and scheduledMonth together", async () => {
    queuedRows.push([{ id: TXN_ID }], [joinedRow()], []);
    const res = await patch(TXN_ID, {
      amount: 2500000,
      transactionDate: "2026-02-10",
      scheduledMonth: "2026-02-15",
    });
    expect(res.status).toBe(200);
    expect(setMock).toHaveBeenCalledWith({
      amount: 2500000,
      transactionDate: "2026-02-10",
      scheduledMonth: "2026-02-01", // normalized to the first of the month
      updatedAt: expect.any(Date),
    });
  });

  it("preserves cents on a non-CLP amount (does not force an integer)", async () => {
    queuedRows.push([{ id: TXN_ID }], [joinedRow()], []);
    const res = await patch(TXN_ID, { amount: -1234.56 });
    expect(res.status).toBe(200);
    expect(setMock).toHaveBeenCalledWith({
      amount: -1234.56,
      updatedAt: expect.any(Date),
    });
  });

  it("marks a non-null categoryId as manually categorized", async () => {
    queuedRows.push([{ id: TXN_ID }], [joinedRow()], []);
    const res = await patch(TXN_ID, { categoryId: CATEGORY_ID });
    expect(res.status).toBe(200);
    expect(setMock).toHaveBeenCalledWith({
      categoryId: CATEGORY_ID,
      isManuallyCategorized: true,
      updatedAt: expect.any(Date),
    });
  });

  it("clears the category with null as a manual choice", async () => {
    queuedRows.push([{ id: TXN_ID }], [joinedRow()], []);
    const res = await patch(TXN_ID, { categoryId: null });
    expect(res.status).toBe(200);
    const values = setMock.mock.calls[0][0] as Record<string, unknown>;
    expect(values.categoryId).toBeNull();
    expect(values.isManuallyCategorized).toBe(true);
  });

  it("moves the row to another product", async () => {
    queuedRows.push([{ id: TXN_ID }], [joinedRow()], []);
    const res = await patch(TXN_ID, { productId: PRODUCT_ID });
    expect(res.status).toBe(200);
    expect(setMock).toHaveBeenCalledWith({
      productId: PRODUCT_ID,
      updatedAt: expect.any(Date),
    });
  });

  it("strips unknown keys instead of rejecting them", async () => {
    // A manual row (externalId null): the description edit stays on description.
    queuedRows.push([{ externalId: null }], [{ id: TXN_ID }], [joinedRow()], []);
    const res = await patch(TXN_ID, { description: "X", nope: "ignored" });
    expect(res.status).toBe(200);
    const values = setMock.mock.calls[0][0] as Record<string, unknown>;
    expect(values).not.toHaveProperty("nope");
  });

  it("returns 404 editing a missing or deleted row", async () => {
    queuedRows.push([]); // update touches no row
    const res = await patch(TXN_ID, { description: "X" });
    expect(res.status).toBe(404);
  });
});

describe("PATCH /api/transactions/[id] notes", () => {
  it("stores a trimmed note and returns the full detail", async () => {
    // No preload: update.returning, then the detail + link reads.
    queuedRows.push(
      [{ id: TXN_ID }],
      [joinedRow({ notes: "Nota de prueba\nSegunda línea" })],
      []
    );
    const res = await patch(TXN_ID, {
      notes: "  Nota de prueba\nSegunda línea \n",
    });
    expect(res.status).toBe(200);
    expect(setMock).toHaveBeenCalledWith({
      notes: "Nota de prueba\nSegunda línea",
      updatedAt: expect.any(Date),
    });
    expect(selectMock).toHaveBeenCalledTimes(2);
    const body = await res.json();
    expect(body.id).toBe(TXN_ID);
    expect(body.notes).toBe("Nota de prueba\nSegunda línea");
    expect(body.product).toEqual(expect.objectContaining({ id: PRODUCT_ID }));
  });

  it.each([
    ["an empty string", ""],
    ["a whitespace-only string", "  \n\t "],
    ["null", null],
  ])("clears the note with %s", async (_name, notes) => {
    queuedRows.push([{ id: TXN_ID }], [joinedRow({ notes: null })], []);
    const res = await patch(TXN_ID, { notes });
    expect(res.status).toBe(200);
    expect(setMock).toHaveBeenCalledWith({
      notes: null,
      updatedAt: expect.any(Date),
    });
    expect((await res.json()).notes).toBeNull();
  });

  it("accepts a note at the length limit once trimmed", async () => {
    const note = "x".repeat(TRANSACTION_NOTES_MAX_LENGTH);
    queuedRows.push([{ id: TXN_ID }], [joinedRow({ notes: note })], []);
    const res = await patch(TXN_ID, { notes: `  ${note}  ` });
    expect(res.status).toBe(200);
    expect(setMock).toHaveBeenCalledWith({
      notes: note,
      updatedAt: expect.any(Date),
    });
  });

  it("rejects an overlong note with 400 on the notes field", async () => {
    const res = await patch(TXN_ID, {
      notes: "x".repeat(TRANSACTION_NOTES_MAX_LENGTH + 1),
    });
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.field).toBe("notes");
    expect(json.error).toContain(String(TRANSACTION_NOTES_MAX_LENGTH));
    expect(setMock).not.toHaveBeenCalled();
  });

  it("writes the note alongside other fields", async () => {
    queuedRows.push([{ id: TXN_ID }], [joinedRow()], []);
    const res = await patch(TXN_ID, {
      notes: "Nota de prueba",
      amount: 1000000,
    });
    expect(res.status).toBe(200);
    expect(setMock).toHaveBeenCalledWith({
      amount: 1000000,
      notes: "Nota de prueba",
      updatedAt: expect.any(Date),
    });
  });

  it("returns the full detail when notes come with a location", async () => {
    queuedRows.push(
      [{ id: TXN_ID }],
      [
        joinedRow({
          locationCity: "Ciudad Ficticia",
          locationIsManual: true,
        }),
      ],
      []
    );
    const res = await patch(TXN_ID, {
      notes: "Nota de prueba",
      location: { city: "Ciudad Ficticia" },
    });
    expect(res.status).toBe(200);
    expect(setMock).toHaveBeenCalledWith(
      expect.objectContaining({
        notes: "Nota de prueba",
        locationCity: "Ciudad Ficticia",
        locationIsManual: true,
      })
    );
    expect(selectMock).toHaveBeenCalledTimes(2);
    const body = await res.json();
    expect(body.id).toBe(TXN_ID);
    expect(body.notes).toBe("Nota de prueba");
    expect(body.location).toEqual(
      expect.objectContaining({ city: "Ciudad Ficticia" })
    );
    expect(body.locationIsManual).toBe(true);
    expect(body.product).toEqual(expect.objectContaining({ id: PRODUCT_ID }));
  });

  it("returns 404 for a notes-only edit of a missing or deleted row", async () => {
    queuedRows.push([]); // update touches no row
    const res = await patch(TXN_ID, { notes: "Nota de prueba" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Transaction not found" });
    // The update itself is guarded against editing a soft-deleted row.
    const sql = updateWhereSql(0).toLowerCase();
    expect(sql).toContain("deleted_at");
    expect(sql).toContain("is null");
  });
});

function del(id: string) {
  return DELETE(
    new Request(`https://dashboard.example/api/transactions/${id}`, {
      method: "DELETE",
    }),
    { params: Promise.resolve({ id }) }
  );
}

describe("PATCH /api/transactions/[id] assigned rubro", () => {
  it("assigns a known rubro to a row without a source code and recomputes", async () => {
    queuedRows.push(
      [{ sourceCode: null, known: true }],
      [{ id: TXN_ID }],
      [joinedRow({ assignedMerchantCategoryCode: "5411", assignedMerchantCategoryIsManual: true })],
      []
    );

    const res = await patch(TXN_ID, { assignedMerchantCategoryCode: " 5411 " });

    expect(res.status).toBe(200);
    expect((await res.json()).assignedMerchantCategoryCode).toBe("5411");
    expect(setMock).toHaveBeenCalledWith({
      assignedMerchantCategoryCode: "5411",
      assignedMerchantCategoryIsManual: true,
      assignedMerchantCategoryAutomationId: null,
      updatedAt: expect.any(Date),
    });
    const recomputed = executeMock.mock.calls.map(([q]) => new PgDialect().sqlToQuery(q as SQL).sql);
    expect(recomputed.some((q) => q.includes("recompute_automations"))).toBe(true);
    // The lookup asks the database whether the code is known.
    const columns = selectMock.mock.calls[0][0] as Record<string, unknown>;
    expect(new PgDialect().sqlToQuery(columns.known as SQL).sql).toContain(
      "merchant_category_code_is_known("
    );
  });

  it("clears the assigned rubro with null", async () => {
    queuedRows.push([{ sourceCode: null, known: false }], [{ id: TXN_ID }], [joinedRow()], []);

    const res = await patch(TXN_ID, { assignedMerchantCategoryCode: null });

    expect(res.status).toBe(200);
    expect(setMock).toHaveBeenCalledWith({
      assignedMerchantCategoryCode: null,
      assignedMerchantCategoryIsManual: true,
      assignedMerchantCategoryAutomationId: null,
      updatedAt: expect.any(Date),
    });
  });

  it("returns 400 when a scrape fills the source code between the check and the write", async () => {
    const violation = Object.assign(new Error("check violation"), {
      cause: { code: "23514", constraint_name: "chk_transactions_assigned_merchant_category" },
    });
    queuedRows.push([{ sourceCode: null, known: true }], violation);

    const res = await patch(TXN_ID, { assignedMerchantCategoryCode: "5411" });

    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe("assignedMerchantCategoryCode");
  });

  it.each([
    ["the row has a source code", { sourceCode: "5812", known: true }, "5411"],
    ["clearing on a row with a source code", { sourceCode: "5812", known: false }, null],
    ["the code is not known", { sourceCode: null, known: false }, "0001"],
  ])("rejects with 400 when %s", async (_name, lookup, code) => {
    queuedRows.push([lookup]);

    const res = await patch(TXN_ID, { assignedMerchantCategoryCode: code });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: expect.any(String),
      field: "assignedMerchantCategoryCode",
      issues: [{ path: "assignedMerchantCategoryCode", message: expect.any(String) }],
    });
    expect(setMock).not.toHaveBeenCalled();
  });

  it("returns 404 for a missing or deleted row", async () => {
    queuedRows.push([]);

    const res = await patch(TXN_ID, { assignedMerchantCategoryCode: "5411" });

    expect(res.status).toBe(404);
    expect(setMock).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/transactions/[id]", () => {
  it("rejects a malformed id before reading", async () => {
    const res = await del("not-a-uuid");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: expect.any(String), field: "id" });
    expect(selectMock).not.toHaveBeenCalled();
  });

  it("soft-deletes an imported row (external id), keeping it in the table", async () => {
    queuedRows.push([{ externalId: "SYNTH-0001" }], []);
    const res = await del(TXN_ID);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, softDeleted: true });
    expect(setMock).toHaveBeenCalledWith(
      expect.objectContaining({ deletedAt: expect.any(Date) })
    );
    expect(deleteMock).not.toHaveBeenCalled();
    // The lookup only considers rows that are not already soft-deleted.
    const sql = whereSql(0).toLowerCase();
    expect(sql).toContain("deleted_at");
    expect(sql).toContain("is null");
  });

  it("hard-deletes a manual row (no external id)", async () => {
    queuedRows.push([{ externalId: null }], []);
    const res = await del(TXN_ID);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, softDeleted: false });
    expect(deleteMock).toHaveBeenCalledOnce();
    expect(setMock).not.toHaveBeenCalled();
  });

  it("treats an empty-string external id as manual (hard delete)", async () => {
    queuedRows.push([{ externalId: "" }], []);
    const res = await del(TXN_ID);
    expect((await res.json()).softDeleted).toBe(false);
    expect(deleteMock).toHaveBeenCalledOnce();
  });

  it("returns 404 for an unknown or already-deleted row", async () => {
    queuedRows.push([]);
    const res = await del(TXN_ID);
    expect(res.status).toBe(404);
    expect(setMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it("returns 500 when the lookup fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    queuedRows.push(new Error("synthetic connection failure"));
    const res = await del(TXN_ID);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error" });
  });
});
