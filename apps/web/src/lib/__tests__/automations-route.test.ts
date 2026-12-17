import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The automations API's contracts: bodies and query strings validated before
// any work (400 `{ error, field, issues }`), defaults filled in, and the DB
// helpers' outcomes mapped to status codes. The helpers are doubles here;
// their SQL runs in automations.db.test.ts. Every id is synthetic.

const helpers = {
  listAutomations: vi.fn(),
  createAutomation: vi.fn(),
  updateAutomation: vi.fn(),
  deleteAutomation: vi.fn(),
  previewAutomation: vi.fn(),
  reapplyAutomations: vi.fn(),
  automationOptions: vi.fn(),
};
vi.mock("@/lib/automations/db", () => helpers);

const collection = await import("@/app/api/automations/route");
const item = await import("@/app/api/automations/[id]/route");
const preview = await import("@/app/api/automations/preview/route");
const reapply = await import("@/app/api/automations/reapply/route");

const ID = "11111111-1111-4111-8111-111111111111";
const CATEGORY_ID = "22222222-2222-4222-8222-222222222222";
const DEFINITION = {
  conditions: [{ field: "description", op: "contains", value: "COMERCIO" }],
  actions: { set_category: CATEGORY_ID },
};

function request(method: string, path: string, body?: unknown) {
  return new NextRequest(new URL(`http://localhost:3000${path}`), {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  for (const fn of Object.values(helpers)) fn.mockReset();
});

describe("POST /api/automations", () => {
  it("creates with defaults and answers 201 { automation, changed }", async () => {
    helpers.createAutomation.mockResolvedValue({ ok: true, automation: { id: ID }, changed: 3 });
    const res = await collection.POST(
      request("POST", "/api/automations", { name: "Prueba", ...DEFINITION })
    );
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ automation: { id: ID }, changed: 3 });
    expect(helpers.createAutomation).toHaveBeenCalledWith({
      name: "Prueba",
      enabled: true,
      preset: null,
      applyToExisting: true,
      matchMode: "all",
      priority: 0,
      ...DEFINITION,
    });
  });

  it.each<[string, unknown, string]>([
    ["no name", DEFINITION, "name"],
    ["an empty condition list", { name: "x", ...DEFINITION, conditions: [] }, "conditions"],
    [
      "a bad condition",
      { name: "x", ...DEFINITION, conditions: [{ field: "amount", min: 1 }] },
      "conditions[0].currency",
    ],
    ["an unknown action", { name: "x", ...DEFINITION, actions: { set_colour: "x" } }, "actions"],
    ["an unknown preset", { name: "x", ...DEFINITION, preset: "rule" }, "preset"],
  ])("rejects %s on %s", async (_name, body, field) => {
    const res = await collection.POST(request("POST", "/api/automations", body));
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.field).toBe(field);
    expect(json.issues.length).toBeGreaterThan(0);
    expect(helpers.createAutomation).not.toHaveBeenCalled();
  });
});

describe("missing references", () => {
  const missing = { ok: false, error: "La categoría no existe", field: "actions.set_category" };
  const issues = [{ path: "actions.set_category", message: "La categoría no existe" }];

  it("answers 400 on create and on edit", async () => {
    helpers.createAutomation.mockResolvedValue(missing);
    const created = await collection.POST(
      request("POST", "/api/automations", { name: "Prueba", ...DEFINITION })
    );
    expect(created.status).toBe(400);
    expect(await created.json()).toEqual({ error: missing.error, field: missing.field, issues });

    helpers.updateAutomation.mockResolvedValue(missing);
    const edited = await item.PATCH(
      request("PATCH", `/api/automations/${ID}`, { actions: DEFINITION.actions }),
      ctx(ID)
    );
    expect(edited.status).toBe(400);
    expect((await edited.json()).field).toBe("actions.set_category");
  });
});

describe("rubro groups", () => {
  const conditions = [{ field: "merchant_category_code", values: ["5999", "group:no-existe"] }];

  it("passes group tokens through and answers 400 for an unknown group", async () => {
    const missing = {
      ok: false,
      error: "El grupo de rubros no existe",
      field: "conditions[0].values[1]",
    };
    helpers.createAutomation.mockResolvedValue(missing);

    const res = await collection.POST(
      request("POST", "/api/automations", { name: "Prueba", ...DEFINITION, conditions })
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: missing.error,
      field: missing.field,
      issues: [{ path: missing.field, message: missing.error }],
    });
    expect(helpers.createAutomation.mock.calls[0][0].conditions).toEqual(conditions);
  });

  it("answers 400 for an unknown group on edit", async () => {
    const missing = {
      ok: false,
      error: "El grupo de rubros no existe",
      field: "conditions[0].values[1]",
    };
    helpers.updateAutomation.mockResolvedValue(missing);

    const res = await item.PATCH(request("PATCH", `/api/automations/${ID}`, { conditions }), ctx(ID));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: missing.error,
      field: missing.field,
      issues: [{ path: missing.field, message: missing.error }],
    });
    expect(helpers.updateAutomation).toHaveBeenCalledWith(ID, { conditions, recompute: true });
  });

  it("rejects a malformed group token before any lookup", async () => {
    const res = await collection.POST(
      request("POST", "/api/automations", {
        name: "Prueba",
        ...DEFINITION,
        conditions: [{ field: "merchant_category_code", values: ["group:No Existe"] }],
      })
    );

    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe("conditions[0].values[0]");
    expect(helpers.createAutomation).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/automations/[id]", () => {
  it("passes the patch with recompute on by default", async () => {
    helpers.updateAutomation.mockResolvedValue({ ok: true, automation: { id: ID }, changed: 0 });
    const res = await item.PATCH(
      request("PATCH", `/api/automations/${ID}`, { enabled: false }),
      ctx(ID.toUpperCase())
    );
    expect(res.status).toBe(200);
    expect(helpers.updateAutomation).toHaveBeenCalledWith(ID, {
      enabled: false,
      recompute: true,
    });
  });

  it("answers 404 for an unknown automation and 400 for a bad id or empty patch", async () => {
    helpers.updateAutomation.mockResolvedValue(null);
    expect(
      (await item.PATCH(request("PATCH", "/x", { priority: 5 }), ctx(ID))).status
    ).toBe(404);
    const badId = await item.PATCH(request("PATCH", "/x", { priority: 5 }), ctx("nope"));
    expect(badId.status).toBe(400);
    expect((await badId.json()).field).toBe("id");
    const empty = await item.PATCH(request("PATCH", "/x", { recompute: false }), ctx(ID));
    expect(empty.status).toBe(400);
  });
});

describe("DELETE /api/automations/[id]", () => {
  it.each([
    ["", true],
    ["?recompute=true", true],
    ["?recompute=false", false],
  ])("reads recompute from %j", async (query, expected) => {
    helpers.deleteAutomation.mockResolvedValue({ id: ID, changed: 0 });
    const res = await item.DELETE(request("DELETE", `/api/automations/${ID}${query}`), ctx(ID));
    expect(res.status).toBe(200);
    expect(helpers.deleteAutomation).toHaveBeenCalledWith(ID, expected);
  });

  it("rejects a malformed recompute and answers 404 for an unknown id", async () => {
    const bad = await item.DELETE(
      request("DELETE", `/api/automations/${ID}?recompute=yes`),
      ctx(ID)
    );
    expect(bad.status).toBe(400);
    expect((await bad.json()).field).toBe("recompute");
    helpers.deleteAutomation.mockResolvedValue(null);
    expect((await item.DELETE(request("DELETE", "/x"), ctx(ID))).status).toBe(404);
  });
});

describe("POST /api/automations/preview", () => {
  it("fills the definition defaults and the limit", async () => {
    helpers.previewAutomation.mockResolvedValue({ matchCount: 0, wouldChangeCount: 0, sample: [] });
    const res = await preview.POST(
      request("POST", "/api/automations/preview", { definition: DEFINITION, search: "  " })
    );
    expect(res.status).toBe(200);
    expect(helpers.previewAutomation).toHaveBeenCalledWith({
      definition: { matchMode: "all", priority: 0, ...DEFINITION },
      selfId: undefined,
      search: undefined,
      limit: 20,
    });
  });

  it("answers 503 with a Spanish reason when the preview times out", async () => {
    helpers.previewAutomation.mockRejectedValue(
      Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" })
    );
    const res = await preview.POST(
      request("POST", "/api/automations/preview", { definition: DEFINITION })
    );
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/tardó demasiado/);
  });

  it.each<[string, unknown, string]>([
    ["no definition", {}, "definition"],
    ["a bad selfId", { definition: DEFINITION, selfId: "x" }, "selfId"],
    ["a limit over 100", { definition: DEFINITION, limit: 101 }, "limit"],
  ])("rejects %s on %s", async (_name, body, field) => {
    const res = await preview.POST(request("POST", "/api/automations/preview", body));
    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe(field);
  });
});

describe("POST /api/automations/reapply", () => {
  it("reapplies everything or one automation, 404 when unknown", async () => {
    helpers.reapplyAutomations.mockResolvedValueOnce({ changed: 4 });
    const all = await reapply.POST(request("POST", "/api/automations/reapply", {}));
    expect(await all.json()).toEqual({ changed: 4 });
    expect(helpers.reapplyAutomations).toHaveBeenLastCalledWith(undefined);

    helpers.reapplyAutomations.mockResolvedValueOnce(null);
    const one = await reapply.POST(
      request("POST", "/api/automations/reapply", { automationId: ID })
    );
    expect(one.status).toBe(404);
    expect(helpers.reapplyAutomations).toHaveBeenLastCalledWith(ID);
  });
});
