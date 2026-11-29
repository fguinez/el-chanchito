import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";

// The automations API and helpers (V052) against a real PostgreSQL: create and
// apply, edit and delete with and without recompute, the preview counts, the
// reapply, the panel's category-rule route, the category routes that read or
// drop automations, and the three example automations end to end. Runs only
// with TEST_DATABASE_URL naming a disposable server (`make test-db-up` starts
// one): the suite creates its own chanchito_test_* database, applies every
// migration with migrate.mjs, and drops it at the end. Without the variable
// it is skipped.
//
// Every name, description and amount is synthetic (see the repo's personal
// data policy): fake products, card 1234, $ 999.999 / $ 1.000.000 movements.

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const MIGRATE = path.resolve(__dirname, "../../../../../packages/db-schema/migrate.mjs");

type Db = typeof import("@/lib/db");
type AutomationsDb = typeof import("@/lib/automations/db");
type CollectionRoute = typeof import("@/app/api/automations/route");
type ItemRoute = typeof import("@/app/api/automations/[id]/route");
type PreviewRoute = typeof import("@/app/api/automations/preview/route");
type ReapplyRoute = typeof import("@/app/api/automations/reapply/route");
type OptionsRoute = typeof import("@/app/api/automations/options/route");
type CategoryRuleRoute = typeof import("@/app/api/transactions/[id]/category-rule/route");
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
}

describe.skipIf(!ADMIN_URL)("automations (real PostgreSQL)", () => {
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
  let categoriesRoute: CategoriesRoute;
  let categoryRoute: CategoryRoute;
  let checking: string;
  let card: string;
  let food: string;
  let other: string;

  async function txn(description: string, opts: TxnOptions = {}) {
    const [row] = await sql`
      INSERT INTO transactions (product_id, description, amount, transaction_date,
        source, category_id, is_manually_categorized, deleted_at, location_country, notes)
      VALUES (${opts.productId ?? checking}, ${description}, ${opts.amount ?? -999999},
        ${opts.date ?? "2026-01-15"}, 'test', ${opts.categoryId ?? null},
        ${opts.manual ?? false}, ${opts.deleted ? new Date() : null},
        ${opts.country ?? null}, ${opts.notes ?? null})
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

  it("a delete without recompute keeps the values and their dangling provenance", async () => {
    const a = await txn("COMERCIO EJEMPLO");
    const { automation } = await create(categoryAutomation("ejemplo", food));
    expect(await remove(automation.id, false)).toEqual({ id: automation.id, changed: 0 });
    expect(await row(a)).toMatchObject({ category_id: food, category_automation_id: automation.id });
    const missing = await item.DELETE(send("DELETE", `/api/automations/${automation.id}`), {
      params: Promise.resolve({ id: automation.id }),
    });
    expect(missing.status).toBe(404);

    // A full reapply clears what the deleted automation left behind.
    const res = await reapply.POST(send("POST", "/api/automations/reapply", {}));
    expect(await res.json()).toEqual({ changed: 1 });
    expect(await row(a)).toMatchObject({ category_id: null, category_automation_id: null });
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

  it("the recompute helper leaves untouched rows alone", async () => {
    const a = await txn("COMERCIO EJEMPLO");
    expect(await dbModule.db.transaction((tx) => lib.recompute(tx, [a]))).toBe(0);
    expect(await dbModule.db.transaction((tx) => lib.recompute(tx, []))).toBe(0);
  });
});
