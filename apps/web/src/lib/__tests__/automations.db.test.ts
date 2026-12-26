import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { actionsSchema, conditionSchema } from "@/lib/automations/schema";
import { ADMIN_URL, describeDb } from "./db-suite";

// The automations API and helpers (V052) against a real PostgreSQL: create and
// apply, edit and delete with and without recompute, the preview counts, the
// reapply, the panel's category-rule route, the category routes that read or
// drop automations, and the three example automations end to end. Runs only
// with TEST_DATABASE_URL naming a disposable server (`make test-db-up` starts
// one): the suite creates its own chanchito_test_* database, applies every
// migration with migrate.mjs, and drops it at the end. Without the variable it
// is skipped, or fails in CI.
//
// Every name, description and amount is synthetic (see the repo's personal
// data policy): fake products, card 1234, $ 999.999 / $ 1.000.000 movements.

const MIGRATE = path.resolve(__dirname, "../../../../../packages/db-schema/migrate.mjs");

type Db = typeof import("@/lib/db");
type AutomationsDb = typeof import("@/lib/automations/db");
type CollectionRoute = typeof import("@/app/api/automations/route");
type ItemRoute = typeof import("@/app/api/automations/[id]/route");
type PreviewRoute = typeof import("@/app/api/automations/preview/route");
type ReapplyRoute = typeof import("@/app/api/automations/reapply/route");
type OptionsRoute = typeof import("@/app/api/automations/options/route");
type CategoryRuleRoute = typeof import("@/app/api/transactions/[id]/category-rule/route");
type TransactionRoute = typeof import("@/app/api/transactions/[id]/route");
type CategoriesRoute = typeof import("@/app/api/categories/route");
type CategoryRoute = typeof import("@/app/api/categories/[id]/route");

interface TxnOptions {
  amount?: number;
  date?: string;
  productId?: string;
  categoryId?: string;
  manual?: boolean;
  deleted?: boolean;
  country?: string;
  notes?: string;
  /** Synthetic coordinates (both or neither, as the table's CHECK wants). */
  latitude?: number;
  longitude?: number;
}

describeDb("automations (real PostgreSQL)", () => {
  const dbName = `chanchito_test_${randomUUID().replace(/-/g, "")}`;
  let admin: ReturnType<typeof postgres>;
  let sql: ReturnType<typeof postgres>;
  let dbModule: Db;
  let lib: AutomationsDb;
  let collection: CollectionRoute;
  let item: ItemRoute;
  let preview: PreviewRoute;
  let reapply: ReapplyRoute;
  let options: OptionsRoute;
  let categoryRule: CategoryRuleRoute;
  let transactionRoute: TransactionRoute;
  let categoriesRoute: CategoriesRoute;
  let categoryRoute: CategoryRoute;
  let checking: string;
  let card: string;
  let food: string;
  let other: string;

  async function txn(description: string, opts: TxnOptions = {}) {
    const [row] = await sql`
      INSERT INTO transactions (product_id, description, amount, transaction_date,
        source, category_id, is_manually_categorized, deleted_at, location_country, notes,
        location_latitude, location_longitude)
      VALUES (${opts.productId ?? checking}, ${description}, ${opts.amount ?? -999999},
        ${opts.date ?? "2026-01-15"}, 'test', ${opts.categoryId ?? null},
        ${opts.manual ?? false}, ${opts.deleted ? new Date() : null},
        ${opts.country ?? null}, ${opts.notes ?? null},
        ${opts.latitude ?? null}, ${opts.longitude ?? null})
      RETURNING id`;
    return row.id as string;
  }

  async function row(id: string) {
    const [r] = await sql`
      SELECT category_id, is_manually_categorized, category_automation_id,
        auto_description, description_automation_id, notes, notes_automation_id,
        is_internal_transfer, internal_transfer_automation_id
      FROM transactions WHERE id = ${id}`;
    return r;
  }

  function send(method: string, url: string, body?: unknown) {
    return new NextRequest(`http://localhost:3000${url}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function create(body: Record<string, unknown>) {
    const res = await collection.POST(send("POST", "/api/automations", body));
    expect(res.status).toBe(201);
    return (await res.json()) as { automation: { id: string }; changed: number };
  }

  async function patch(id: string, body: unknown) {
    const res = await item.PATCH(send("PATCH", `/api/automations/${id}`, body), {
      params: Promise.resolve({ id }),
    });
    expect(res.status).toBe(200);
    return res.json();
  }

  async function remove(id: string, recompute: boolean) {
    const res = await item.DELETE(
      send("DELETE", `/api/automations/${id}?recompute=${recompute}`),
      { params: Promise.resolve({ id }) }
    );
    expect(res.status).toBe(200);
    return res.json();
  }

  async function runPreview(body: unknown) {
    const res = await preview.POST(send("POST", "/api/automations/preview", body));
    expect(res.status).toBe(200);
    return res.json();
  }

  function categoryAutomation(keyword: string, categoryId: string, extra = {}) {
    return {
      name: `${keyword} (prueba)`,
      conditions: [{ field: "description", op: "contains", value: keyword }],
      actions: { set_category: categoryId },
      ...extra,
    };
  }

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
    dbModule = await import("@/lib/db");
    lib = await import("@/lib/automations/db");
    collection = await import("@/app/api/automations/route");
    item = await import("@/app/api/automations/[id]/route");
    preview = await import("@/app/api/automations/preview/route");
    reapply = await import("@/app/api/automations/reapply/route");
    options = await import("@/app/api/automations/options/route");
    categoryRule = await import("@/app/api/transactions/[id]/category-rule/route");
    transactionRoute = await import("@/app/api/transactions/[id]/route");
    categoriesRoute = await import("@/app/api/categories/route");
    categoryRoute = await import("@/app/api/categories/[id]/route");
  });

  beforeEach(async () => {
    await sql`
      TRUNCATE automations, transactions, products, accounts, institutions, users CASCADE`;
    const [user] = await sql`INSERT INTO users (name) VALUES ('Usuario de prueba') RETURNING id`;
    const [inst] = await sql`
      INSERT INTO institutions (slug, name) VALUES ('banco-de-prueba', 'Banco de Prueba')
      RETURNING id`;
    const [account] = await sql`
      INSERT INTO accounts (user_id, institution_id) VALUES (${user.id}, ${inst.id})
      RETURNING id`;
    const [a] = await sql`
      INSERT INTO products (account_id, kind, name, slug, currency)
      VALUES (${account.id}, 'checking', 'Cuenta corriente 00-000-00000-01', 'checking', 'CLP')
      RETURNING id`;
    const [b] = await sql`
      INSERT INTO products (account_id, kind, name, slug, currency)
      VALUES (${account.id}, 'credit_card', 'Tarjeta 1234', 'card', 'CLP')
      RETURNING id`;
    checking = a.id;
    card = b.id;
    await sql`DELETE FROM categories WHERE name LIKE 'Prueba %'`;
    const [c1] = await sql`INSERT INTO categories (name) VALUES ('Prueba Comida') RETURNING id`;
    const [c2] = await sql`INSERT INTO categories (name) VALUES ('Prueba Otra') RETURNING id`;
    food = c1.id;
    other = c2.id;
  });

  afterAll(async () => {
    await sql?.end();
    if (admin) {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await admin.end();
    }
  });

  it("lists in rank order", async () => {
    const low = await create(categoryAutomation("uno", food, { priority: 1 }));
    const high = await create(categoryAutomation("dos", food, { priority: 9 }));
    const res = await collection.GET();
    const ids = ((await res.json()) as { id: string }[]).map((a) => a.id);
    expect(ids).toEqual([high.automation.id, low.automation.id]);
  });

  it("applies a new automation to existing rows, never to manual or deleted ones", async () => {
    const plain = await txn("COMERCIO EJEMPLO");
    const manual = await txn("COMERCIO EJEMPLO", { categoryId: other, manual: true });
    const cleared = await txn("COMERCIO EJEMPLO", { manual: true });
    const deleted = await txn("COMERCIO EJEMPLO", { deleted: true });
    const unrelated = await txn("OTRO COMERCIO");

    const { automation, changed } = await create(categoryAutomation("ejemplo", food));
    expect(changed).toBe(1);
    expect(await row(plain)).toMatchObject({
      category_id: food,
      category_automation_id: automation.id,
      is_manually_categorized: false,
    });
    expect((await row(manual)).category_id).toBe(other);
    expect((await row(cleared)).category_id).toBeNull();
    expect((await row(deleted)).category_id).toBeNull();
    expect((await row(unrelated)).category_id).toBeNull();

    // The insert trigger applies it to future rows.
    const future = await txn("comercio ejemplo 2");
    expect((await row(future)).category_automation_id).toBe(automation.id);
  });

  it("applyToExisting false leaves existing rows alone", async () => {
    const existing = await txn("COMERCIO EJEMPLO");
    const { changed } = await create(categoryAutomation("ejemplo", food, { applyToExisting: false }));
    expect(changed).toBe(0);
    expect((await row(existing)).category_id).toBeNull();
  });

  it("an edit with recompute moves owned rows and drops rows that no longer match", async () => {
    const a = await txn("COMERCIO EJEMPLO UNO");
    const b = await txn("COMERCIO EJEMPLO DOS");
    const manual = await txn("COMERCIO EJEMPLO UNO", { categoryId: food, manual: true });
    const { automation } = await create(categoryAutomation("ejemplo", food));
    expect((await row(b)).category_id).toBe(food);

    const edited = await patch(automation.id, {
      conditions: [{ field: "description", op: "contains", value: "uno" }],
      actions: { set_category: other },
    });
    expect(edited.changed).toBe(2);
    expect(await row(a)).toMatchObject({ category_id: other, category_automation_id: automation.id });
    expect(await row(b)).toMatchObject({ category_id: null, category_automation_id: null });
    expect((await row(manual)).category_id).toBe(food);

    // Disabling it with recompute resets what it owns.
    await patch(automation.id, { enabled: false });
    expect((await row(a)).category_id).toBeNull();
  });

  it("an edit without recompute keeps the rows as they are", async () => {
    const a = await txn("COMERCIO EJEMPLO");
    const { automation } = await create(categoryAutomation("ejemplo", food));
    const edited = await patch(automation.id, { actions: { set_category: other }, recompute: false });
    expect(edited).toMatchObject({ changed: 0, automation: { actions: { set_category: other } } });
    expect(await row(a)).toMatchObject({ category_id: food, category_automation_id: automation.id });

    // A later reapply of that one automation catches up.
    const res = await reapply.POST(
      send("POST", "/api/automations/reapply", { automationId: automation.id })
    );
    expect(await res.json()).toEqual({ changed: 1 });
    expect((await row(a)).category_id).toBe(other);
  });

  it("a delete with recompute hands the rows to the next automation", async () => {
    const a = await txn("COMERCIO EJEMPLO");
    const broad = await create(categoryAutomation("comercio", other, { priority: 1 }));
    const narrow = await create(categoryAutomation("ejemplo", food, { priority: 5 }));
    expect((await row(a)).category_automation_id).toBe(narrow.automation.id);

    expect(await remove(narrow.automation.id, true)).toEqual({
      id: narrow.automation.id,
      changed: 1,
    });
    expect(await row(a)).toMatchObject({
      category_id: other,
      category_automation_id: broad.automation.id,
    });
  });

  it("a delete without recompute keeps the values, no longer automation-owned", async () => {
    const a = await txn("COMERCIO EJEMPLO");
    const { automation } = await create({
      ...categoryAutomation("ejemplo", food),
      actions: {
        set_category: food,
        set_description: "Comercio",
        set_note: "nota",
        mark_internal_transfer: true,
        set_location: { country: "Chile" },
      },
    });
    expect(await remove(automation.id, false)).toEqual({ id: automation.id, changed: 0 });
    const [kept] = await sql`
      SELECT category_id, category_automation_id, auto_description, description_automation_id,
        notes, notes_automation_id, notes_is_manual, is_internal_transfer,
        internal_transfer_automation_id, internal_transfer_is_manual, location_country,
        location_automation_id
      FROM transactions WHERE id = ${a}`;
    expect(kept).toEqual({
      category_id: food,
      category_automation_id: null,
      auto_description: "Comercio",
      description_automation_id: null,
      notes: "nota",
      notes_automation_id: null,
      notes_is_manual: false,
      is_internal_transfer: true,
      internal_transfer_automation_id: null,
      internal_transfer_is_manual: false,
      location_country: "Chile",
      location_automation_id: null,
    });
    const missing = await item.DELETE(send("DELETE", `/api/automations/${automation.id}`), {
      params: Promise.resolve({ id: automation.id }),
    });
    expect(missing.status).toBe(404);

    // A full reapply leaves them: nothing owns them any more.
    const res = await reapply.POST(send("POST", "/api/automations/reapply", {}));
    expect(await res.json()).toEqual({ changed: 0 });
    expect(await row(a)).toMatchObject({ category_id: food, notes: "nota" });
  });

  it("previews counts and pending actions with the SQL semantics", async () => {
    const fresh = await txn("COMERCIO EJEMPLO", { date: "2026-01-20" });
    // Manual category and a note already written: nothing left to fill.
    await txn("COMERCIO EJEMPLO", {
      categoryId: other,
      manual: true,
      notes: "nota propia",
      date: "2026-01-10",
    });
    const noted = await txn("COMERCIO EJEMPLO OTRO", { notes: "ya escrita", date: "2026-01-05" });
    await txn("COMERCIO EJEMPLO", { deleted: true });
    await txn("FARMACIA");

    const definition = {
      conditions: [{ field: "description", op: "contains", value: "ejemplo" }],
      actions: { set_category: food, set_note: "nota de prueba" },
    };
    const result = await runPreview({ definition });
    expect(result).toMatchObject({ matchCount: 3, wouldChangeCount: 2 });
    expect(result.sample.map((s: { id: string }) => s.id)).toEqual(
      expect.arrayContaining([fresh, noted])
    );
    expect(result.sample[0]).toMatchObject({
      id: fresh,
      date: "2026-01-20",
      description: "COMERCIO EJEMPLO",
      displayDescription: "COMERCIO EJEMPLO",
      amount: -999999,
      currency: "CLP",
      productName: "Cuenta corriente 00-000-00000-01",
      pendingActions: ["set_category", "set_note"],
    });
    const notedRow = result.sample.find((s: { id: string }) => s.id === noted);
    expect(notedRow.pendingActions).toEqual(["set_category"]);
    // Nothing was written.
    expect((await row(fresh)).category_id).toBeNull();

    // A search narrows the matches and their counts.
    expect(await runPreview({ definition, search: "otro" })).toMatchObject({
      matchCount: 1,
      wouldChangeCount: 1,
    });
    expect((await runPreview({ definition, limit: 1 })).sample).toHaveLength(1);
  });

  it("previews against the other automations' ranks, and an edit through selfId", async () => {
    const a = await txn("COMERCIO EJEMPLO");
    const strong = await create(categoryAutomation("comercio", other, { priority: 10 }));
    const definition = {
      conditions: [{ field: "description", op: "contains", value: "ejemplo" }],
      actions: { set_category: food },
    };
    // A higher-ranked automation already owns the category.
    expect(await runPreview({ definition })).toMatchObject({ matchCount: 1, wouldChangeCount: 0 });
    expect(await runPreview({ definition: { ...definition, priority: 11 } })).toMatchObject({
      wouldChangeCount: 1,
    });
    // Previewing an edit of the owner itself: same value, nothing changes.
    expect(
      await runPreview({
        definition: { ...definition, actions: { set_category: other }, priority: 10 },
        selfId: strong.automation.id,
      })
    ).toMatchObject({ wouldChangeCount: 0 });
    expect(
      (
        await runPreview({
          definition: { ...definition, priority: 10 },
          selfId: strong.automation.id,
        })
      ).sample[0].pendingActions
    ).toEqual(["set_category"]);
    expect((await row(a)).category_id).toBe(other);
  });

  it("explains per action why rows would not change, over every match", async () => {
    const free = await txn("COMERCIO EJEMPLO", { date: "2026-01-20" });
    await txn("COMERCIO EJEMPLO", { categoryId: other, manual: true, date: "2026-01-10" });
    await txn("COMERCIO EJEMPLO", { categoryId: other, manual: true, date: "2026-01-09" });
    await txn("TIENDA EJEMPLO", { date: "2026-01-05" });
    const strong = await create({
      ...categoryAutomation("tienda", other, { priority: 7 }),
      name: "Tienda (prueba)",
    });
    const definition = {
      conditions: [{ field: "description", op: "contains", value: "ejemplo" }],
      actions: { set_category: food, set_location: { city: "Santiago", country: "Chile" } },
    };
    const result = await runPreview({ definition, limit: 1 });
    expect(result.matchCount).toBe(4);
    expect(result.actionSummary).toEqual({
      set_category: {
        pending: 1,
        blocked: { manual: 2, outranked: 1 },
        outranking: [
          { id: strong.automation.id, name: "Tienda (prueba)", priority: 7, count: 1 },
        ],
        outrankingMaxPriority: 7,
      },
      set_location: { pending: 4, blocked: {}, outranking: [], outrankingMaxPriority: null },
    });
    // The counts cover every match, the sample only the newest.
    expect(result.sample).toHaveLength(1);
    expect(result.sample[0]).toMatchObject({
      id: free,
      pendingActions: ["set_category", "set_location"],
      outcomes: [
        { action: "set_category", pending: true },
        { action: "set_location", pending: true },
      ],
    });
    const outranked = await runPreview({ definition, search: "tienda" });
    expect(outranked.sample[0].outcomes[0]).toEqual({
      action: "set_category",
      pending: false,
      reason: "outranked",
      automationId: strong.automation.id,
      automationName: "Tienda (prueba)",
      automationPriority: 7,
    });
  });

  it("sets a location only on rows without one", async () => {
    const bare = await txn("CAFE EJEMPLO");
    const located = await txn("CAFE EJEMPLO", { country: "Peru" });
    await create({
      name: "Ubicación de prueba",
      conditions: [{ field: "description", op: "contains", value: "cafe" }],
      actions: { set_location: { name: "Cafe de prueba", city: "Santiago", country: "Chile" } },
    });
    const [a] = await sql`SELECT location_name, location_city, location_country,
      location_automation_id FROM transactions WHERE id = ${bare}`;
    expect(a).toMatchObject({
      location_name: "Cafe de prueba",
      location_city: "Santiago",
      location_country: "Chile",
    });
    expect(a.location_automation_id).not.toBeNull();
    const [b] = await sql`SELECT location_name, location_country FROM transactions
      WHERE id = ${located}`;
    expect(b).toEqual({ location_name: null, location_country: "Peru" });
  });

  describe("map locations (V053)", () => {
    // A synthetic point and offsets along the meridian: 0.002° of latitude
    // is ~222 m, 0.01° ~1.1 km.
    const point = { latitude: -33, longitude: -70 };

    async function location(id: string) {
      const [r] = await sql`SELECT location_name, location_city, location_country,
        location_latitude::float8 AS latitude, location_longitude::float8 AS longitude,
        location_automation_id FROM transactions WHERE id = ${id}`;
      return r;
    }

    it("matches a near condition inside the radius only, never without coordinates", async () => {
      const inside = await txn("COMPRA", { latitude: -33.002, longitude: -70 });
      const outside = await txn("COMPRA", { latitude: -33.01, longitude: -70 });
      const bare = await txn("COMPRA");
      const textOnly = await txn("COMPRA", { country: "Chile" });
      const { changed } = await create({
        name: "Cerca de prueba",
        conditions: [
          { field: "location", op: "near", ...point, radius_m: 500, label: "Tienda de ejemplo" },
        ],
        actions: { set_note: "Cerca" },
      });
      expect(changed).toBe(1);
      expect((await row(inside)).notes).toBe("Cerca");
      for (const id of [outside, bare, textOnly]) expect((await row(id)).notes).toBeNull();

      // A new insert inside the radius gets it from the trigger.
      const later = await txn("OTRA COMPRA", { latitude: -32.999, longitude: -70.001 });
      expect((await row(later)).notes).toBe("Cerca");

      const result = await runPreview({
        definition: {
          conditions: [{ field: "location", op: "near", ...point, radius_m: 2000 }],
          actions: { set_note: "Cerca" },
        },
      });
      expect(result.matchCount).toBe(3);
    });

    it("writes a pin with set_location and clears only what it set on recompute", async () => {
      const target = await txn("CAFE EJEMPLO");
      const { automation } = await create({
        name: "Pin de prueba",
        conditions: [{ field: "description", op: "contains", value: "cafe" }],
        actions: { set_location: { ...point } },
      });
      expect(await location(target)).toMatchObject({
        location_name: null,
        location_city: null,
        location_country: null,
        ...point,
        location_automation_id: automation.id,
      });

      // Adding a name re-applies with the same pin.
      await patch(automation.id, {
        actions: { set_location: { name: "Tienda de ejemplo", ...point } },
      });
      expect(await location(target)).toMatchObject({
        location_name: "Tienda de ejemplo",
        ...point,
        location_automation_id: automation.id,
      });

      // A different pin with the same name is a change: the preview says so...
      const moved = await runPreview({
        selfId: automation.id,
        definition: {
          conditions: [{ field: "description", op: "contains", value: "cafe" }],
          actions: { set_location: { name: "Tienda de ejemplo", latitude: -33.5, longitude: -70.5 } },
        },
      });
      expect(moved.sample[0].outcomes).toEqual([{ action: "set_location", pending: true }]);
      expect(moved.wouldChangeCount).toBe(1);

      // ...and moving only the pin (texts identical) re-applies the coordinates.
      const movedOnly = await patch(automation.id, {
        actions: { set_location: { name: "Tienda de ejemplo", latitude: -33.5, longitude: -70.5 } },
      });
      expect(movedOnly.changed).toBe(1);
      expect(await location(target)).toMatchObject({
        location_name: "Tienda de ejemplo",
        latitude: -33.5,
        longitude: -70.5,
        location_automation_id: automation.id,
      });
      const again = await runPreview({
        selfId: automation.id,
        definition: {
          conditions: [{ field: "description", op: "contains", value: "cafe" }],
          actions: { set_location: { name: "Tienda de ejemplo", latitude: -33.5, longitude: -70.5 } },
        },
      });
      expect(again.sample[0].outcomes).toEqual([
        { action: "set_location", pending: false, reason: "same_value" },
      ]);

      // No longer matching: the pin and the text it set go away together.
      await patch(automation.id, {
        conditions: [{ field: "description", op: "contains", value: "otra cosa" }],
      });
      expect(await location(target)).toMatchObject({
        location_name: null,
        latitude: null,
        longitude: null,
        location_automation_id: null,
      });
    });

    it("never touches a pin it did not set", async () => {
      const scraped = await txn("CAFE EJEMPLO", { latitude: -33.01, longitude: -70 });
      const { automation } = await create({
        name: "Pin de prueba",
        conditions: [{ field: "description", op: "contains", value: "cafe" }],
        actions: { set_location: { ...point, city: "Ciudad de ejemplo" } },
      });
      await remove(automation.id, true);
      expect(await location(scraped)).toMatchObject({
        location_city: null,
        latitude: -33.01,
        longitude: -70,
        location_automation_id: null,
      });
    });

    it("refuses a bad radius, a bad coordinate or half a pin in the CHECK", async () => {
      const note = { set_note: "x" };
      const near = { field: "location", op: "near", ...point, radius_m: 500 };
      const bad: [unknown[], unknown][] = [
        [[{ ...near, radius_m: 49 }], note],
        [[{ ...near, radius_m: 50001 }], note],
        [[{ ...near, radius_m: 500.5 }], note],
        [[{ ...near, radius_m: "500" }], note],
        [[{ ...near, latitude: 90.5 }], note],
        [[{ ...near, longitude: -181 }], note],
        [[{ field: "location", op: "near", latitude: -33, radius_m: 500 }], note],
        [[{ ...near, label: " " }], note],
        [[{ field: "direction", value: "expense" }], { set_location: { latitude: -33 } }],
        [[{ field: "direction", value: "expense" }], { set_location: { name: "x", longitude: -70 } }],
        [[{ field: "direction", value: "expense" }], { set_location: { latitude: 91, longitude: 0 } }],
        [[{ field: "direction", value: "expense" }], { set_location: { latitude: "-33", longitude: -70 } }],
      ];
      for (const [conditions, actions] of bad) {
        await expect(
          sql`INSERT INTO automations (name, conditions, actions)
            VALUES ('Inválida', ${sql.json(conditions as never)}, ${sql.json(actions as never)})`
        ).rejects.toThrow(/chk_automations_definition/);
      }
    });
  });

  describe("merchant category codes (V055)", () => {
    async function withMcc(description: string, mcc: string | null, pending = false) {
      const id = await txn(description);
      await sql`UPDATE transactions SET merchant_category_code = ${mcc}, is_pending = ${pending}
        WHERE id = ${id}`;
      return id;
    }

    it("matches rows whose code is listed, never rows without one", async () => {
      const restaurant = await withMcc("COMPRA RUBRO", "5812");
      const other = await withMcc("COMPRA RUBRO", "5411");
      const none = await withMcc("COMPRA RUBRO", null);
      const { changed } = await create({
        name: "Rubro de prueba",
        conditions: [{ field: "merchant_category_code", values: ["5812", "5999"] }],
        actions: { set_note: "Rubro" },
      });
      expect(changed).toBe(1);
      expect((await row(restaurant)).notes).toBe("Rubro");
      for (const id of [other, none]) expect((await row(id)).notes).toBeNull();

      const result = await runPreview({
        definition: {
          conditions: [{ field: "merchant_category_code", values: ["5411", "5812"] }],
          actions: { set_note: "Rubro" },
        },
      });
      expect(result.matchCount).toBe(2);
    });

    it("matches a whole rubro group mixed with a code (V059)", async () => {
      const restaurant = await withMcc("COMPRA GRUPO", "5814");
      const listed = await withMcc("COMPRA GRUPO", "5999");
      const other = await withMcc("COMPRA GRUPO", "5411");
      const none = await withMcc("COMPRA GRUPO", null);

      const { changed } = await create({
        name: "Grupo de prueba",
        conditions: [{ field: "merchant_category_code", values: ["group:restaurantes", "5999"] }],
        actions: { set_note: "Grupo" },
      });

      expect(changed).toBe(2);
      for (const id of [restaurant, listed]) expect((await row(id)).notes).toBe("Grupo");
      for (const id of [other, none]) expect((await row(id)).notes).toBeNull();
    });

    it("answers 400 for an unknown rubro group on create and edit", async () => {
      const conditions = [{ field: "merchant_category_code", values: ["5812", "group:no-existe"] }];
      const { automation } = await create({
        name: "Grupo editable",
        conditions: [{ field: "merchant_category_code", values: ["5812"] }],
        actions: { set_note: "x" },
      });

      const created = await collection.POST(
        send("POST", "/api/automations", { name: "Grupo", conditions, actions: { set_note: "x" } })
      );
      const edited = await item.PATCH(
        send("PATCH", `/api/automations/${automation.id}`, { conditions }),
        { params: Promise.resolve({ id: automation.id }) }
      );

      for (const res of [created, edited]) {
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({
          error: "El grupo de rubros no existe",
          field: "conditions[0].values[1]",
        });
      }
    });

    it("refuses an unknown rubro group written straight to the table", async () => {
      await expect(
        sql`INSERT INTO automations (name, conditions, actions)
          VALUES ('Inválida',
            ${sql.json([{ field: "merchant_category_code", values: ["group:no-existe"] }] as never)},
            ${sql.json({ set_note: "x" })})`
      ).rejects.toThrow(/unknown merchant category group/);
    });

    it("refuses a malformed code list in the CHECK", async () => {
      for (const values of [[], ["581"], ["58120"], [5812], ["58a2"], ["group:"], ["group:A"]]) {
        await expect(
          sql`INSERT INTO automations (name, conditions, actions)
            VALUES ('Inválida', ${sql.json([{ field: "merchant_category_code", values }] as never)},
              ${sql.json({ set_note: "x" })})`
        ).rejects.toThrow(/chk_automations_definition/);
      }
    });

    it("the transaction detail labels the code (ranges too) and says pending", async () => {
      const detail = async (id: string) => {
        const res = await transactionRoute.GET(
          new Request(`http://localhost:3000/api/transactions/${id}`),
          { params: Promise.resolve({ id }) }
        );
        expect(res.status).toBe(200);
        return res.json();
      };
      expect(await detail(await withMcc("COMPRA", "5812", true))).toMatchObject({
        merchantCategoryCode: "5812",
        merchantCategoryLabel: "Restaurantes",
        isPending: true,
      });
      // 3000-3350 is the airlines range: no row of its own, still labelled.
      expect(await detail(await withMcc("COMPRA", "3001"))).toMatchObject({
        merchantCategoryCode: "3001",
        merchantCategoryLabel: "Aerolíneas",
        isPending: false,
      });
      expect(await detail(await withMcc("COMPRA", "0001"))).toMatchObject({
        merchantCategoryCode: "0001",
        merchantCategoryLabel: null,
      });
      expect(await detail(await withMcc("COMPRA", null))).toMatchObject({
        merchantCategoryCode: null,
        merchantCategoryLabel: null,
        isPending: false,
      });
    });
  });

  describe("the three example automations", () => {
    it("1: description, country and date range -> category and note", async () => {
      const hit = await txn("CAFE EJEMPLO", { country: "Chile", date: "2026-02-10" });
      const wrongCountry = await txn("CAFE EJEMPLO", { country: "Peru", date: "2026-02-10" });
      const wrongDate = await txn("CAFE EJEMPLO", { country: "Chile", date: "2026-03-10" });
      await create({
        name: "Viaje de prueba",
        conditions: [
          { field: "description", op: "contains", value: "cafe" },
          { field: "location", subfield: "country", op: "exact", value: "chile" },
          { field: "date_range", from: "2026-02-01", to: "2026-02-28" },
        ],
        actions: { set_category: food, set_note: "Viaje de prueba" },
      });
      expect(await row(hit)).toMatchObject({ category_id: food, notes: "Viaje de prueba" });
      expect((await row(wrongCountry)).category_id).toBeNull();
      expect((await row(wrongDate)).notes).toBeNull();
    });

    it("2: exact amount on card 1234 in the first days -> category, description, transfer", async () => {
      const hit = await txn("PAGO EJEMPLO", { productId: card, amount: -1000000, date: "2026-01-03" });
      const late = await txn("PAGO EJEMPLO", { productId: card, amount: -1000000, date: "2026-01-06" });
      const otherProduct = await txn("PAGO EJEMPLO", { amount: -1000000, date: "2026-01-03" });
      const otherAmount = await txn("PAGO EJEMPLO", { productId: card, amount: -999999, date: "2026-01-03" });
      await create({
        name: "Pago de prueba",
        conditions: [
          { field: "amount", min: -1000000, max: -1000000, currency: "CLP" },
          { field: "product", values: [card] },
          { field: "day_of_month", from: 1, to: 5 },
        ],
        actions: {
          set_category: other,
          set_description: "Pago de prueba",
          mark_internal_transfer: true,
        },
      });
      expect(await row(hit)).toMatchObject({
        category_id: other,
        auto_description: "Pago de prueba",
        is_internal_transfer: true,
      });
      for (const id of [late, otherProduct, otherAmount]) {
        expect(await row(id)).toMatchObject({ category_id: null, is_internal_transfer: false });
      }
    });

    it("3: product and an amount range -> description", async () => {
      const low = await txn("COMPRA", { productId: card, amount: -1000000 });
      const high = await txn("COMPRA", { productId: card, amount: -2500000 });
      const outside = await txn("COMPRA", { productId: card, amount: -999999 });
      const checkingRow = await txn("COMPRA", { amount: -1000000 });
      await create({
        name: "Compra grande de prueba",
        conditions: [
          { field: "product", values: [card] },
          { field: "amount", min: 1000000, max: 2500000, currency: "CLP", abs: true },
        ],
        actions: { set_description: "Compra grande" },
      });
      expect((await row(low)).auto_description).toBe("Compra grande");
      expect((await row(high)).auto_description).toBe("Compra grande");
      expect((await row(outside)).auto_description).toBeNull();
      expect((await row(checkingRow)).auto_description).toBeNull();
    });
  });

  it("stores every condition kind and action the schemas accept (CHECK parity)", async () => {
    const id = "33333333-3333-4333-8333-333333333333";
    const conditions: unknown[] = [
      { field: "description", op: "exact", value: " COMERCIO\t" },
      { field: "description", op: "contains", value: "x" },
      { field: "description", op: "starts_with", value: "\u00a0prueba" },
      { field: "description", op: "not_contains", value: "y".repeat(500) },
      { field: "amount", min: -1e13, max: 1e13, currency: "CLP" },
      { field: "amount", min: 1234.567, currency: "usd", abs: true },
      { field: "amount", max: 0, currency: "ABCDEFGHIJKL", abs: false },
      { field: "amount", min: 999999, max: 999999, currency: "CLP", abs: null },
      { field: "direction", value: "expense" },
      { field: "direction", value: "income" },
      { field: "currency", values: ["clp", "USD"] },
      { field: "product", values: [id.toUpperCase()] },
      { field: "institution", values: ["banco-de-prueba"] },
      { field: "product_kind", values: ["credit_card", "checking"] },
      { field: "date_range", from: "1000-01-01", to: "9999-12-31" },
      { field: "date_range", from: "2024-02-29" },
      { field: "date_range", to: "2026-12-31", from: null },
      { field: "day_of_month", from: 1, to: 31 },
      { field: "day_of_month", from: 31 },
      { field: "day_of_month", to: 1 },
      { field: "weekday", values: [1, 7, 7] },
      { field: "location", subfield: "country", op: "exact", value: "Chile" },
      { field: "location", subfield: "city", op: "contains", value: "x" },
      { field: "location", subfield: "name", op: "exact", value: "Tienda" },
      { field: "location", op: "near", latitude: -33, longitude: -70, radius_m: 50 },
      {
        field: "location",
        op: "near",
        latitude: 90,
        longitude: -180,
        radius_m: 50000,
        label: "Tienda de ejemplo",
      },
      { field: "location", op: "near", latitude: -33.0000004, longitude: 180, radius_m: 500, label: null },
      { field: "merchant_category_code", values: ["5812", " 0742", "5812"] },
      { field: "merchant_category_code", values: [" group:juegos-de-azar", "5999"] },
      { field: "category", op: "is_empty" },
      { field: "category", op: "in", values: [id] },
    ];
    const actions = actionsSchema.parse({
      set_category: id,
      set_description: "z".repeat(500),
      set_note: " nota\t",
      mark_internal_transfer: true,
      set_location: { name: " Lugar\t", city: "c".repeat(500), country: "Chile" },
    });
    for (const location of [
      { name: "x" },
      { city: "y" },
      { country: "z" },
      { latitude: -33, longitude: -70 },
      { name: "x", latitude: -90, longitude: 180 },
    ]) {
      const only = actionsSchema.parse({ set_location: location });
      await expect(
        sql`INSERT INTO automations (name, conditions, actions)
          VALUES ('Paridad ubicación', ${sql.json([{ field: "direction", value: "expense" }])},
            ${sql.json(only)})`
      ).resolves.toBeDefined();
    }
    await sql`DELETE FROM automations WHERE name = 'Paridad ubicación'`;
    for (const raw of conditions) {
      const cond = conditionSchema.parse(raw);
      await expect(
        sql`INSERT INTO automations (name, conditions, actions)
          VALUES ('Paridad', ${sql.json([cond])}, ${sql.json(actions)})`
      ).resolves.toBeDefined();
    }
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM automations`;
    expect(n).toBe(conditions.length);
  });

  it("refuses a missing category or product on create and on edit (400)", async () => {
    const missing = randomUUID();
    const res = await collection.POST(
      send("POST", "/api/automations", categoryAutomation("ejemplo", missing))
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: "La categoría no existe",
      field: "actions.set_category",
    });

    const byCategory = await collection.POST(
      send("POST", "/api/automations", {
        name: "Prueba",
        conditions: [
          { field: "description", op: "contains", value: "x" },
          { field: "category", op: "in", values: [food, missing] },
        ],
        actions: { set_note: "nota" },
      })
    );
    expect((await byCategory.json()).field).toBe("conditions[1].values[1]");

    const { automation } = await create(categoryAutomation("ejemplo", food));
    const edited = await item.PATCH(
      send("PATCH", `/api/automations/${automation.id}`, {
        conditions: [{ field: "product", values: [missing] }],
      }),
      { params: Promise.resolve({ id: automation.id }) }
    );
    expect(edited.status).toBe(400);
    expect(await edited.json()).toMatchObject({
      error: "El producto no existe",
      field: "conditions[0].values[0]",
    });
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM automations`;
    expect(n).toBe(1);
  });

  it("refuses an unknown rubro to assign (400) and saves a known one", async () => {
    const body = (code: string) => ({
      name: "Rubro",
      conditions: [{ field: "description", op: "contains", value: "x" }],
      actions: { set_merchant_category: code },
    });

    const unknown = await collection.POST(send("POST", "/api/automations", body("0001")));
    const known = await collection.POST(send("POST", "/api/automations", body("5812")));

    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({
      error: "El rubro no existe",
      field: "actions.set_merchant_category",
    });
    expect(known.status).toBe(201);
  });

  describe("POST /api/transactions/[id]/category-rule", () => {
    function apply(id: string, categoryId: string, extra = {}) {
      return categoryRule.POST(
        send("POST", `/api/transactions/${id}/category-rule`, { categoryId, ...extra }),
        { params: Promise.resolve({ id }) }
      );
    }

    it("creates an exact category automation above the others and applies it", async () => {
      // A broader automation that already categorized some rows.
      await create(categoryAutomation("comercio", other, { priority: 10 }));
      const target = await txn("COMERCIO EJEMPLO SPA");
      const sameCase = await txn("comercio ejemplo spa ");
      const manual = await txn("COMERCIO EJEMPLO SPA", { categoryId: other, manual: true });
      const deleted = await txn("COMERCIO EJEMPLO SPA", { deleted: true });
      const longer = await txn("COMERCIO EJEMPLO SPA SUCURSAL");

      const res = await apply(target, food);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({
        created: true,
        updatedCount: 1,
        transactionUpdated: true,
        automation: {
          preset: "category",
          priority: 11,
          conditions: [{ field: "description", op: "exact", value: "COMERCIO EJEMPLO SPA" }],
          actions: { set_category: food },
        },
      });
      expect(await row(target)).toMatchObject({
        category_id: food,
        is_manually_categorized: true,
        category_automation_id: null,
      });
      expect(await row(sameCase)).toMatchObject({
        category_id: food,
        category_automation_id: body.automation.id,
      });
      expect((await row(manual)).category_id).toBe(other);
      // A deleted row is never recomputed.
      expect((await row(deleted)).category_id).not.toBe(food);
      expect((await row(longer)).category_id).toBe(other);

      // Future rows: the exact automation outranks the broader one.
      const future = await txn(" comercio ejemplo SPA");
      expect((await row(future)).category_id).toBe(food);
    });

    it("reuses the automation for the same description, re-enabling it", async () => {
      const target = await txn("COMERCIO EJEMPLO SPA");
      const first = await (await apply(target, other)).json();
      await patch(first.automation.id, { enabled: false, recompute: false });

      const second = await (await apply(target, food)).json();
      expect(second).toMatchObject({
        created: false,
        automation: { id: first.automation.id, enabled: true, actions: { set_category: food } },
      });
      const [{ n }] = await sql`SELECT count(*)::int AS n FROM automations`;
      expect(n).toBe(1);
    });

    it("raises a reused automation above the other category automations", async () => {
      const target = await txn("COMERCIO EJEMPLO SPA");
      const first = await (await apply(target, other)).json();
      expect(first.automation.priority).toBe(0);
      // A broader automation now outranks it, and owns another row.
      const broad = await create(categoryAutomation("comercio", other, { priority: 20 }));
      const sibling = await txn("COMERCIO EJEMPLO SPA");
      expect((await row(sibling)).category_automation_id).toBe(broad.automation.id);

      const second = await (await apply(target, food)).json();
      expect(second).toMatchObject({
        created: false,
        updatedCount: 1,
        automation: { id: first.automation.id, priority: 21 },
      });
      expect(await row(sibling)).toMatchObject({
        category_id: food,
        category_automation_id: first.automation.id,
      });
      // Already on top: the priority is left as it is.
      const third = await (await apply(target, food)).json();
      expect(third.automation.priority).toBe(21);
    });

    it("takes over rows categorized without provenance, not manual ones", async () => {
      const target = await txn("COMERCIO EJEMPLO SPA");
      // Categorized before V052 (or by a rule since deleted): no provenance.
      const legacy = await txn("comercio ejemplo spa", { categoryId: other });
      const manual = await txn("COMERCIO EJEMPLO SPA", { categoryId: other, manual: true });
      const longer = await txn("COMERCIO EJEMPLO SPA SUCURSAL", { categoryId: other });

      const body = await (await apply(target, food)).json();
      expect(body).toMatchObject({ created: true, updatedCount: 1 });
      expect(await row(legacy)).toMatchObject({
        category_id: food,
        category_automation_id: body.automation.id,
        is_manually_categorized: false,
      });
      expect((await row(manual)).category_id).toBe(other);
      expect((await row(longer)).category_id).toBe(other);
    });

    it("onlyIfUncategorized fills empty rows only, leaving legacy categories", async () => {
      const target = await txn("COMERCIO EJEMPLO SPA");
      const legacy = await txn("COMERCIO EJEMPLO SPA", { categoryId: other });
      const empty = await txn("COMERCIO EJEMPLO SPA");
      const body = await (await apply(target, food, { onlyIfUncategorized: true })).json();
      expect(body).toMatchObject({ updatedCount: 1, transactionUpdated: true });
      expect((await row(legacy)).category_id).toBe(other);
      expect((await row(empty)).category_id).toBe(food);
    });

    it("serializes concurrent saves of the same description into one automation", async () => {
      const a = await txn("COMERCIO EJEMPLO SPA");
      const b = await txn("comercio ejemplo spa");
      const outcomes = await Promise.all([apply(a, food), apply(b, food)]);
      const bodies = await Promise.all(outcomes.map((r) => r.json()));
      expect(bodies.filter((o) => o.created)).toHaveLength(1);
      const [{ n }] = await sql`SELECT count(*)::int AS n FROM automations`;
      expect(n).toBe(1);
    });

    it("keys on PostgreSQL's trim, so a trailing NBSP still matches", async () => {
      const target = await txn("COMERCIO EJEMPLO SPA ");
      expect((await apply(target, food)).status).toBe(200);
      const future = await txn("COMERCIO EJEMPLO SPA ");
      expect((await row(future)).category_id).toBe(food);
    });

    it("refuses a blank description, an unknown category and a deleted row", async () => {
      const blank = await apply(await txn("   "), food);
      expect(blank.status).toBe(400);
      expect((await blank.json()).field).toBe("description");
      const unknown = await apply(await txn("COMERCIO"), randomUUID());
      expect((await unknown.json()).field).toBe("categoryId");
      const gone = await apply(await txn("COMERCIO", { deleted: true }), food);
      expect(gone.status).toBe(404);
      const [{ n }] = await sql`SELECT count(*)::int AS n FROM automations`;
      expect(n).toBe(0);
    });

    it("onlyIfUncategorized leaves a row recategorized meanwhile alone", async () => {
      const stale = await txn("COMERCIO EJEMPLO SPA", { categoryId: other, manual: true });
      const fresh = await txn("COMERCIO EJEMPLO SPA");
      const body = await (await apply(stale, food, { onlyIfUncategorized: true })).json();
      expect(body).toMatchObject({ created: true, updatedCount: 1, transactionUpdated: false });
      expect((await row(stale)).category_id).toBe(other);
      expect((await row(fresh)).category_id).toBe(food);
    });
  });

  describe("category routes", () => {
    it("GET /api/categories counts the automations that set each category", async () => {
      await create(categoryAutomation("uno", food));
      await create(categoryAutomation("dos", food));
      const res = await categoriesRoute.GET();
      const cats = (await res.json()) as { id: string; automationCount: number }[];
      expect(cats.find((c) => c.id === food)?.automationCount).toBe(2);
      expect(cats.find((c) => c.id === other)?.automationCount).toBe(0);
    });

    it("PUT /api/categories reapplies every automation", async () => {
      const a = await txn("COMERCIO EJEMPLO");
      await create(categoryAutomation("ejemplo", food, { applyToExisting: false }));
      const res = await categoriesRoute.PUT();
      expect(await res.json()).toEqual({ assigned: 1 });
      expect((await row(a)).category_id).toBe(food);
    });

    it("DELETE drops the category from automations and recomputes its rows", async () => {
      const a = await txn("COMERCIO EJEMPLO");
      const manual = await txn("OTRA COSA", { categoryId: food, manual: true });
      const only = await create(categoryAutomation("ejemplo", food, { priority: 5 }));
      const mixed = await create({
        ...categoryAutomation("comercio", food, { priority: 3 }),
        actions: { set_category: food, set_note: "nota de prueba" },
      });
      const fallback = await create(categoryAutomation("comercio", other, { priority: 1 }));
      expect((await row(a)).category_automation_id).toBe(only.automation.id);

      const res = await categoryRoute.DELETE(send("DELETE", `/api/categories/${food}`), {
        params: Promise.resolve({ id: food }),
      });
      expect(await res.json()).toEqual({
        id: food,
        uncategorized: 2,
        automationsDeleted: 1,
        automationsUpdated: 1,
        automationsDisabled: 0,
      });
      const left = await sql`SELECT id, actions FROM automations ORDER BY priority DESC`;
      expect(left.map((r) => [r.id, r.actions])).toEqual([
        [mixed.automation.id, { set_note: "nota de prueba" }],
        [fallback.automation.id, { set_category: other }],
      ]);
      // The next automation picks the rows up; the manual one is free again.
      expect(await row(a)).toMatchObject({
        category_id: other,
        category_automation_id: fallback.automation.id,
      });
      expect(await row(manual)).toMatchObject({ category_id: null, is_manually_categorized: false });
    });
  });

  it("DELETE strips the category from `category in` conditions", async () => {
    const both = await create({
      name: "Ambas",
      conditions: [
        { field: "description", op: "contains", value: "x" },
        { field: "category", op: "in", values: [food, other] },
      ],
      actions: { set_note: "nota" },
    });
    const emptied = await create({
      name: "Solo comida",
      conditions: [
        { field: "description", op: "contains", value: "x" },
        { field: "category", op: "in", values: [food] },
      ],
      actions: { set_note: "nota" },
    });
    const onlyCondition = await create({
      name: "Sin otra condición",
      conditions: [{ field: "category", op: "in", values: [food] }],
      actions: { set_note: "nota" },
    });
    const eitherOne = await create({
      name: "Cualquiera",
      matchMode: "any",
      conditions: [
        { field: "description", op: "contains", value: "x" },
        { field: "category", op: "in", values: [food] },
      ],
      actions: { set_note: "nota cualquiera" },
    });
    const alreadyOff = await create({
      name: "Ya apagada",
      enabled: false,
      conditions: [
        { field: "description", op: "contains", value: "y" },
        { field: "category", op: "in", values: [food] },
      ],
      actions: { set_note: "nota" },
    });
    // Owned by "Solo comida" (description x AND category comida) before.
    const owned = await txn("X COMERCIO", { categoryId: food, manual: true });
    await reapply.POST(send("POST", "/api/automations/reapply", {}));
    expect((await row(owned)).notes).toBe("nota");

    const res = await categoryRoute.DELETE(send("DELETE", `/api/categories/${food}`), {
      params: Promise.resolve({ id: food }),
    });
    expect(await res.json()).toMatchObject({
      automationsDeleted: 1,
      automationsUpdated: 2,
      automationsDisabled: 2,
    });
    const left = await sql`SELECT id, enabled, conditions FROM automations ORDER BY name`;
    expect(left.map((r) => [r.id, r.enabled, r.conditions])).toEqual([
      [
        both.automation.id,
        true,
        [
          { field: "description", op: "contains", value: "x" },
          { field: "category", op: "in", values: [other] },
        ],
      ],
      // Under "any", dropping the emptied condition only narrows the match.
      [eitherOne.automation.id, true, [{ field: "description", op: "contains", value: "x" }]],
      // Under "all", dropping it would widen the match: it stays (matching
      // nothing) and the automation is disabled, even one already off.
      [
        emptied.automation.id,
        false,
        [
          { field: "description", op: "contains", value: "x" },
          { field: "category", op: "in", values: [food] },
        ],
      ],
      [
        alreadyOff.automation.id,
        false,
        [
          { field: "description", op: "contains", value: "y" },
          { field: "category", op: "in", values: [food] },
        ],
      ],
    ]);
    expect(left.some((r) => r.id === onlyCondition.automation.id)).toBe(false);
    // Its scope was recomputed: the disabled automation's note is gone, and
    // the "any" one (ranked after it) now fills it.
    expect(await row(owned)).toMatchObject({ category_id: null, notes: "nota cualquiera" });
  });

  it("GET /api/automations/options lists products, institutions and locations", async () => {
    await txn("CAFE", { country: " Chile " });
    await txn("CAFE", { country: "Chile" });
    await txn("CAFE", { country: "Argentina" });
    await txn("CAFE", { country: "Peru", deleted: true });
    const res = await options.GET();
    expect(await res.json()).toEqual({
      products: [
        expect.objectContaining({
          id: checking,
          kind: "checking",
          currency: "CLP",
          institutionSlug: "banco-de-prueba",
          institutionName: "Banco de Prueba",
        }),
        expect.objectContaining({ id: card, name: "Tarjeta 1234", kind: "credit_card" }),
      ],
      institutions: [{ slug: "banco-de-prueba", name: "Banco de Prueba" }],
      currencies: ["CLP"],
      locations: { countries: ["Argentina", "Chile"], cities: [] },
    });
  });

  it("a transaction edit to a matched field re-applies automations to it", async () => {
    const { automation } = await create({
      ...categoryAutomation("ejemplo", food),
      actions: { set_category: food, set_description: "Comercio" },
    });
    const id = await txn("OTRO COMERCIO");
    expect(await row(id)).toMatchObject({ category_id: null, auto_description: null });

    const editTxn = async (body: unknown) => {
      const res = await transactionRoute.PATCH(
        send("PATCH", `/api/transactions/${id}`, body),
        { params: Promise.resolve({ id }) }
      );
      expect(res.status).toBe(200);
    };
    // Manual row (no external id): the edit lands on description, which now matches.
    await editTxn({ description: "COMERCIO EJEMPLO" });
    expect(await row(id)).toMatchObject({
      category_id: food,
      category_automation_id: automation.id,
      auto_description: "Comercio",
      description_automation_id: automation.id,
    });
    // Editing it away from the keyword drops what the automation had set.
    await editTxn({ description: "OTRO COMERCIO" });
    expect(await row(id)).toMatchObject({
      category_id: null,
      category_automation_id: null,
      auto_description: null,
      description_automation_id: null,
    });
  });

  it("clearing a category is manual, so a recompute in the same edit keeps it empty", async () => {
    await create(categoryAutomation("ejemplo", food));
    const id = await txn("COMERCIO EJEMPLO");
    expect(await row(id)).toMatchObject({ category_id: food, is_manually_categorized: false });

    const res = await transactionRoute.PATCH(
      send("PATCH", `/api/transactions/${id}`, {
        categoryId: null,
        description: "OTRO COMERCIO EJEMPLO",
      }),
      { params: Promise.resolve({ id }) }
    );

    expect(res.status).toBe(200);
    expect(await row(id)).toMatchObject({
      category_id: null,
      category_automation_id: null,
      is_manually_categorized: true,
    });
  });

  it("the recompute helper leaves untouched rows alone", async () => {
    const a = await txn("COMERCIO EJEMPLO");
    expect(await dbModule.db.transaction((tx) => lib.recompute(tx, [a]))).toBe(0);
    expect(await dbModule.db.transaction((tx) => lib.recompute(tx, []))).toBe(0);
  });
});
