import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The contract of POST /api/transactions/[id]/category-rule: validation before
// any work, then the outcome of applyCategoryAutomationFromTransaction mapped
// to 200 / 400 / 404 inside one database transaction. The helper is a double
// here; its SQL runs in automations.db.test.ts. Every id and description is
// synthetic (see the repo's personal data policy).

const apply = vi.fn();
const transaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn("tx"));
vi.mock("@/lib/db", () => ({ db: { transaction } }));
vi.mock("@/lib/automations/db", () => ({
  applyCategoryAutomationFromTransaction: (...args: unknown[]) => apply(...args),
}));

const { POST } = await import("@/app/api/transactions/[id]/category-rule/route");

const TXN_ID = "11111111-1111-4111-8111-111111111111";
const CATEGORY_ID = "22222222-2222-4222-8222-222222222222";
const AUTOMATION = { id: "33333333-3333-4333-8333-333333333333", name: "Prueba" };

function post(id: string, body: unknown) {
  return POST(
    new NextRequest(new URL(`http://localhost:3000/api/transactions/${id}/category-rule`), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) }
  );
}

beforeEach(() => {
  apply.mockReset();
  transaction.mockClear();
});

describe("POST /api/transactions/[id]/category-rule", () => {
  it.each([
    ["a malformed id", "not-a-uuid", { categoryId: CATEGORY_ID }, "id"],
    ["a missing categoryId", TXN_ID, {}, "categoryId"],
    ["a malformed categoryId", TXN_ID, { categoryId: "nope" }, "categoryId"],
  ])("rejects %s with 400 before any work", async (_name, id, body, field) => {
    const res = await post(id, body);
    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe(field);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("returns the automation and the counts, lowercasing the ids", async () => {
    apply.mockResolvedValue({
      ok: true,
      automation: AUTOMATION,
      created: true,
      updatedCount: 2,
      transactionUpdated: true,
    });
    const res = await post(TXN_ID.toUpperCase(), {
      categoryId: CATEGORY_ID.toUpperCase(),
      onlyIfUncategorized: true,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      automation: AUTOMATION,
      created: true,
      updatedCount: 2,
      transactionUpdated: true,
    });
    expect(apply).toHaveBeenCalledWith("tx", TXN_ID, CATEGORY_ID, {
      onlyIfUncategorized: true,
    });
  });

  it("maps a missing transaction to 404", async () => {
    apply.mockResolvedValue({ ok: false, status: 404 });
    const res = await post(TXN_ID, { categoryId: CATEGORY_ID });
    expect(res.status).toBe(404);
  });

  it("maps a refused description or category to 400 with issues", async () => {
    apply.mockResolvedValue({
      ok: false,
      status: 400,
      error: "La categoría no existe",
      field: "categoryId",
    });
    const res = await post(TXN_ID, { categoryId: CATEGORY_ID });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "La categoría no existe",
      field: "categoryId",
      issues: [{ path: "categoryId", message: "La categoría no existe" }],
    });
  });
});
