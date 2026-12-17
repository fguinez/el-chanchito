import { beforeEach, describe, expect, it, vi } from "vitest";
import { merchantCategoryCodes, merchantCategoryGroups } from "@/lib/db/schema";
import { argOf, createFakeDb } from "./fake-db";

// GET /api/merchant-categories over a recording double of the db.

const fake = createFakeDb();
vi.mock("@/lib/db", () => ({ db: fake.db }));

const { GET } = await import("@/app/api/merchant-categories/route");

beforeEach(() => {
  fake.reset();
});

const GROUPS = [
  { slug: "supermercados", name: "Supermercados", color: "#16a34a", icon: "shopping-cart", sortOrder: 1 },
  { slug: "otros", name: "Otros", color: "#94a3b8", icon: null, sortOrder: 17 },
];
const CODES = [
  { code: "5411", label: "Supermercados", groupSlug: "supermercados" },
  { code: "7399", label: "Servicios empresariales", groupSlug: "otros" },
];

describe("GET /api/merchant-categories", () => {
  it("answers the groups by sort order and the codes by code", async () => {
    fake.respondWith((query) =>
      argOf(query, "from") === merchantCategoryGroups ? GROUPS : CODES
    );

    const response = await GET();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ groups: GROUPS, codes: CODES });
    const groupsQuery = fake.queries.find((q) => argOf(q, "from") === merchantCategoryGroups);
    const codesQuery = fake.queries.find((q) => argOf(q, "from") === merchantCategoryCodes);
    expect(groupsQuery?.op).toBe("select");
    expect(codesQuery?.op).toBe("select");
    expect(groupsQuery?.calls.some((c) => c.method === "orderBy")).toBe(true);
    expect(codesQuery?.calls.some((c) => c.method === "orderBy")).toBe(true);
    expect(fake.queries.every((q) => q.op === "select")).toBe(true);
  });

  it("answers 500 when either query fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const failing of [merchantCategoryGroups, merchantCategoryCodes]) {
      fake.reset();
      fake.respondWith((query) => {
        if (argOf(query, "from") === failing) throw new Error("db down");
        return [];
      });

      const response = await GET();

      expect(response.status).toBe(500);
    }
  });
});
