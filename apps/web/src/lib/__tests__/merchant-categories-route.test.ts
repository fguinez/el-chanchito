import { beforeEach, describe, expect, it, vi } from "vitest";
import { merchantCategoryCodes } from "@/lib/db/schema";
import { argOf, createFakeDb } from "./fake-db";

// GET /api/merchant-categories over a recording double of the db.

const fake = createFakeDb();
vi.mock("@/lib/db", () => ({ db: fake.db }));

const { GET } = await import("@/app/api/merchant-categories/route");

beforeEach(() => {
  fake.reset();
});

describe("GET /api/merchant-categories", () => {
  it("answers the reference table ordered by code", async () => {
    fake.respondWith(() => [
      { code: "5411", label: "Supermercados" },
      { code: "5812", label: "Restaurantes" },
    ]);

    const response = await GET();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([
      { code: "5411", label: "Supermercados" },
      { code: "5812", label: "Restaurantes" },
    ]);
    const [query] = fake.queries;
    expect(argOf(query, "from")).toBe(merchantCategoryCodes);
    expect(query.calls.some((c) => c.method === "orderBy")).toBe(true);
  });

  it("answers 500 when the query fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    fake.respondWith(() => {
      throw new Error("db down");
    });

    const response = await GET();

    expect(response.status).toBe(500);
  });
});
