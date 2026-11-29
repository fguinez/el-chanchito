// Database side of automations (V052). Matching and applying live in SQL
// (automation_definition_matches, automation_pending_actions,
// recompute_automations, automation_scope); this module only orchestrates
// them so the trigger, the preview and the recomputes share one definition.
//
// Recompute rules: a create recomputes the new automation's scope; an edit
// recomputes the union of its scope before and after the change (rows it
// owned, rows it matched, rows it now matches); a delete takes the scope,
// deletes, then recomputes it. Each runs in one database transaction. Never
// set el_chanchito.applying_automations from here: recompute_automations
// sets it itself, and a manual write must keep looking manual.

import { and, asc, count, desc, eq, isNull, not, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  accounts,
  automations,
  categories,
  institutions,
  products,
  transactions,
} from "@/lib/db/schema";
import { descriptionMatches, displayDescription, notDeleted } from "@/lib/db/transactions";
import { categoryPreset } from "./presets";
import {
  AUTOMATION_TEXT_MAX_LENGTH,
  type ActionKey,
  type AutomationDefinition,
  type AutomationPreviewResult,
  type CreateAutomationInput,
  type UpdateAutomationInput,
} from "./schema";

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Tx | typeof db;
export type AutomationRow = typeof automations.$inferSelect;

/** The order automations win fields in (and the list shows them). */
export const automationRank = [
  desc(automations.priority),
  asc(automations.createdAt),
  asc(automations.id),
];

/** A uuid[] literal for a list of ids read back from Postgres. Drizzle would
 *  expand a JS array into a parameter list, so it travels as one text param. */
function uuidArray(ids: readonly string[]): SQL {
  return sql`${`{${ids.join(",")}}`}::uuid[]`;
}

async function scopeOf(tx: Executor, id: string): Promise<string[]> {
  const [row] = await tx.execute<{ scope: string[] }>(
    sql`SELECT automation_scope(${id}::uuid) AS scope`
  );
  return row?.scope ?? [];
}

/** recompute_automations over `ids` (all non-deleted rows when null); returns
 *  how many rows changed. An empty scope changes nothing. */
export async function recompute(tx: Executor, ids: readonly string[] | null): Promise<number> {
  if (ids !== null && ids.length === 0) return 0;
  const [row] = await tx.execute<{ changed: number }>(
    ids === null
      ? sql`SELECT recompute_automations(NULL) AS changed`
      : sql`SELECT recompute_automations(${uuidArray(ids)}) AS changed`
  );
  return Number(row?.changed ?? 0);
}

export function listAutomations(): Promise<AutomationRow[]> {
  return db.select().from(automations).orderBy(...automationRank);
}

/** Insert an automation; with `applyToExisting`, recompute the rows it
 *  matches so they take its actions now (only empty fields fill). */
export function createAutomation(
  input: CreateAutomationInput
): Promise<{ automation: AutomationRow; changed: number }> {
  const { applyToExisting, ...values } = input;
  return db.transaction(async (tx) => {
    const [automation] = await tx.insert(automations).values(values).returning();
    const changed = applyToExisting ? await recompute(tx, await scopeOf(tx, automation.id)) : 0;
    return { automation, changed };
  });
}

/** Patch an automation (null when it does not exist). With `recompute`, the
 *  rows of its scope before and after the change are recomputed. */
export function updateAutomation(
  id: string,
  input: UpdateAutomationInput
): Promise<{ automation: AutomationRow; changed: number } | null> {
  const { recompute: withRecompute, ...patch } = input;
  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ id: automations.id })
      .from(automations)
      .where(eq(automations.id, id))
      .for("update");
    if (!locked) return null;
    const before = withRecompute ? await scopeOf(tx, id) : [];
    const [automation] = await tx
      .update(automations)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(automations.id, id))
      .returning();
    let changed = 0;
    if (withRecompute) {
      const after = await scopeOf(tx, id);
      changed = await recompute(tx, [...new Set([...before, ...after])]);
    }
    return { automation, changed };
  });
}

/** Delete an automation (null when it does not exist). With `recompute`, the
 *  rows it owned are reset and re-applied by the others; without, they keep
 *  their values, with provenance pointing at an id that no longer exists. */
export function deleteAutomation(
  id: string,
  withRecompute: boolean
): Promise<{ id: string; changed: number } | null> {
  return db.transaction(async (tx) => {
    const scope = withRecompute ? await scopeOf(tx, id) : [];
    const [deleted] = await tx
      .delete(automations)
      .where(eq(automations.id, id))
      .returning({ id: automations.id });
    if (!deleted) return null;
    const changed = withRecompute ? await recompute(tx, scope) : 0;
    return { id: deleted.id, changed };
  });
}

/** Recompute one automation's scope, or every row. Null when the automation
 *  does not exist. */
export function reapplyAutomations(
  automationId?: string
): Promise<{ changed: number } | null> {
  return db.transaction(async (tx) => {
    if (automationId === undefined) return { changed: await recompute(tx, null) };
    const [found] = await tx
      .select({ id: automations.id })
      .from(automations)
      .where(eq(automations.id, automationId));
    if (!found) return null;
    return { changed: await recompute(tx, await scopeOf(tx, automationId)) };
  });
}

/**
 * What a definition would do, evaluated by the same SQL functions the trigger
 * and recompute use: the non-deleted rows it matches (narrowed by `search`),
 * how many of them at least one action would change (only empty, non-manual
 * fields fill, and a higher-ranked automation keeps a field it wins), and the
 * newest `limit` matches with the actions pending on each. `selfId` previews
 * an edit: that automation's stored version is replaced by this one.
 */
export async function previewAutomation(input: {
  definition: AutomationDefinition;
  selfId?: string;
  search?: string;
  limit: number;
}): Promise<AutomationPreviewResult> {
  const { matchMode, conditions, actions, priority } = input.definition;
  const conds = JSON.stringify(conditions);
  const acts = JSON.stringify(actions);
  // `${transactions}` renders the table name, Postgres's whole-row reference.
  const matches = and(
    notDeleted,
    sql`automation_definition_matches(${matchMode}, ${conds}::jsonb, ${transactions})`,
    descriptionMatches(input.search)
  );
  const pending = sql<ActionKey[]>`automation_pending_actions(
    ${matchMode}, ${conds}::jsonb, ${acts}::jsonb, ${priority}::integer,
    ${transactions}, ${input.selfId ?? null}::uuid)`;

  const [[counts], rows] = await Promise.all([
    db
      .select({
        matchCount: count(),
        wouldChangeCount: sql<number>`count(*) FILTER (WHERE cardinality(${pending}) > 0)`.mapWith(
          Number
        ),
      })
      .from(transactions)
      .where(matches),
    db
      .select({
        id: transactions.id,
        date: transactions.transactionDate,
        description: transactions.description,
        displayDescription,
        amount: transactions.amount,
        currency: products.currency,
        productName: products.name,
        pendingActions: pending,
      })
      .from(transactions)
      .innerJoin(products, eq(transactions.productId, products.id))
      .where(matches)
      .orderBy(
        desc(transactions.transactionDate),
        desc(transactions.createdAt),
        desc(transactions.id)
      )
      .limit(input.limit),
  ]);

  return {
    matchCount: counts?.matchCount ?? 0,
    wouldChangeCount: counts?.wouldChangeCount ?? 0,
    sample: rows.map((row) => ({
      ...row,
      amount: Number(row.amount),
      pendingActions: row.pendingActions ?? [],
    })),
  };
}

/** How many automations set each category (set_category), by category id. */
export async function automationCountsByCategory(): Promise<Map<string, number>> {
  const target = sql<string>`${automations.actions}->>'set_category'`;
  const rows = await db
    .select({ categoryId: target, n: count() })
    .from(automations)
    .where(sql`${automations.actions} ? 'set_category'`)
    .groupBy(target);
  return new Map(rows.map((r) => [r.categoryId, r.n]));
}

/**
 * Drop a category from the automations that set it, before the category is
 * deleted: one whose only action is set_category is deleted, the others lose
 * that action and keep the rest. Returns how many were deleted and updated.
 * (The apply step already skips a missing category, so this is about not
 * leaving automations that silently do nothing.)
 */
export async function detachCategoryFromAutomations(
  tx: Tx,
  categoryId: string
): Promise<{ deleted: number; updated: number }> {
  const setsIt = sql`${automations.actions}->>'set_category' = ${categoryId}`;
  const deleted = await tx
    .delete(automations)
    .where(and(setsIt, sql`${automations.actions} - 'set_category' = '{}'::jsonb`))
    .returning({ id: automations.id });
  const updated = await tx
    .update(automations)
    .set({
      actions: sql`${automations.actions} - 'set_category'`,
      updatedAt: new Date(),
    })
    .where(setsIt)
    .returning({ id: automations.id });
  return { deleted: deleted.length, updated: updated.length };
}

export type CategoryAutomationOutcome =
  | {
      ok: true;
      automation: AutomationRow;
      /** False when a category automation on that exact description existed. */
      created: boolean;
      /** Rows besides this one that took the category. */
      updatedCount: number;
      /** Whether this row took the category (false only under
       *  `onlyIfUncategorized`, when it had one or was cleared by hand). */
      transactionUpdated: boolean;
    }
  | { ok: false; status: 404 }
  | { ok: false; status: 400; error: string; field: string };

/**
 * The detail panel's "apply to every transaction with this description" and
 * the suggestions' "Aplicar siempre": give `transactionId` the category
 * (marked manual, as PATCH does) and keep a preset 'category' automation with
 * one exact condition on its raw description. An existing one (same trimmed
 * description ignoring case, the oldest if several) is reused: pointed at the
 * category and enabled. A new one ranks above every automation that sets a
 * category, as exact rules beat keyword rules before V052. Then its scope is
 * recomputed, so the other matching rows without a manual category take it.
 * Run it inside `db.transaction`.
 *
 * `onlyIfUncategorized` (the suggestions, whose row id may be stale) updates
 * this row only while it has no category and is not marked manual.
 */
export async function applyCategoryAutomationFromTransaction(
  tx: Tx,
  transactionId: string,
  categoryId: string,
  options: { onlyIfUncategorized?: boolean } = {}
): Promise<CategoryAutomationOutcome> {
  // btrim() in Postgres, not JS trim(): the matching compares with btrim(),
  // which strips spaces only.
  const [txn] = await tx
    .select({ keyword: sql<string>`btrim(${transactions.description})` })
    .from(transactions)
    .where(and(eq(transactions.id, transactionId), notDeleted))
    .limit(1);
  if (!txn) return { ok: false, status: 404 };
  if (txn.keyword === "" || txn.keyword.length > AUTOMATION_TEXT_MAX_LENGTH) {
    return {
      ok: false,
      status: 400,
      error:
        txn.keyword === ""
          ? "La descripción original está vacía; no se puede crear una automatización"
          : "La descripción es demasiado larga para una automatización",
      field: "description",
    };
  }

  const [category] = await tx
    .select({ id: categories.id, name: categories.name })
    .from(categories)
    .where(eq(categories.id, categoryId))
    .limit(1);
  if (!category) {
    return { ok: false, status: 400, error: "La categoría no existe", field: "categoryId" };
  }

  // Serializes concurrent saves of the same description, so two of them
  // cannot both miss the lookup and insert twice. Released at commit.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(lower(${txn.keyword})))`);
  const [existing] = await tx
    .select({ id: automations.id })
    .from(automations)
    .where(
      and(
        eq(automations.preset, "category"),
        sql`jsonb_array_length(${automations.conditions}) = 1`,
        sql`${automations.conditions}->0->>'field' = 'description'`,
        sql`${automations.conditions}->0->>'op' = 'exact'`,
        sql`lower(btrim(${automations.conditions}->0->>'value')) = lower(${txn.keyword})`
      )
    )
    .orderBy(asc(automations.createdAt), asc(automations.id))
    .limit(1);

  let automation: AutomationRow;
  if (existing) {
    [automation] = await tx
      .update(automations)
      .set({
        actions: sql`${automations.actions} || jsonb_build_object('set_category', ${categoryId}::text)`,
        enabled: true,
        updatedAt: new Date(),
      })
      .where(eq(automations.id, existing.id))
      .returning();
  } else {
    const [top] = await tx
      .select({ priority: sql<number | null>`max(${automations.priority})` })
      .from(automations)
      .where(sql`${automations.actions} ? 'set_category'`);
    const draft = categoryPreset({
      description: txn.keyword,
      categoryId,
      categoryName: category.name,
      op: "exact",
      priority: top?.priority == null ? 0 : Number(top.priority) + 1,
    });
    [automation] = await tx.insert(automations).values(draft).returning();
  }

  const now = new Date();
  let transactionUpdated = true;
  if (options.onlyIfUncategorized) {
    const own = await tx
      .update(transactions)
      .set({ categoryId, isManuallyCategorized: true, updatedAt: now })
      .where(
        and(
          eq(transactions.id, transactionId),
          isNull(transactions.categoryId),
          not(transactions.isManuallyCategorized)
        )
      )
      .returning({ id: transactions.id });
    transactionUpdated = own.length > 0;
  } else {
    await tx
      .update(transactions)
      .set({ categoryId, isManuallyCategorized: true, updatedAt: now })
      .where(eq(transactions.id, transactionId));
  }

  // Rows besides this one that did not already have the category, so the
  // count reports what the recompute actually moved.
  const scope = (await scopeOf(tx, automation.id)).filter((id) => id !== transactionId);
  let updatedCount = 0;
  if (scope.length > 0) {
    const before = await tx
      .select({ id: transactions.id })
      .from(transactions)
      .where(
        and(
          sql`${transactions.id} = ANY(${uuidArray(scope)})`,
          sql`${transactions.categoryId} IS DISTINCT FROM ${categoryId}::uuid`
        )
      );
    await recompute(tx, scope);
    if (before.length > 0) {
      const [moved] = await tx
        .select({ n: count() })
        .from(transactions)
        .where(
          and(
            sql`${transactions.id} = ANY(${uuidArray(before.map((r) => r.id))})`,
            eq(transactions.categoryId, categoryId)
          )
        );
      updatedCount = moved?.n ?? 0;
    }
  }

  return { ok: true, automation, created: !existing, updatedCount, transactionUpdated };
}

export interface AutomationOptions {
  products: {
    id: string;
    name: string;
    kind: string;
    currency: string;
    isActive: boolean;
    institutionSlug: string;
    institutionName: string;
  }[];
  institutions: { slug: string; name: string }[];
  currencies: string[];
  locations: { countries: string[]; cities: string[] };
}

/** The choices the condition builder offers: every product (retired ones
 *  included, they still have rows), institutions, currencies and the
 *  location countries and cities seen on non-deleted rows. */
export async function automationOptions(): Promise<AutomationOptions> {
  const [productRows, countries, cities] = await Promise.all([
    db
      .select({
        id: products.id,
        name: products.name,
        kind: products.kind,
        currency: products.currency,
        isActive: products.isActive,
        institutionSlug: institutions.slug,
        institutionName: institutions.name,
      })
      .from(products)
      .innerJoin(accounts, eq(products.accountId, accounts.id))
      .innerJoin(institutions, eq(accounts.institutionId, institutions.id))
      .orderBy(asc(institutions.name), asc(products.name)),
    distinctLocation(transactions.locationCountry),
    distinctLocation(transactions.locationCity),
  ]);
  const institutionNames = new Map<string, string>();
  for (const p of productRows) institutionNames.set(p.institutionSlug, p.institutionName);
  return {
    products: productRows,
    institutions: [...institutionNames].map(([slug, name]) => ({ slug, name })),
    currencies: [...new Set(productRows.map((p) => p.currency))].sort(),
    locations: { countries, cities },
  };
}

/** Distinct non-blank values of a location column, ignoring case (the
 *  matching does), sorted. */
async function distinctLocation(
  column: typeof transactions.locationCountry | typeof transactions.locationCity
): Promise<string[]> {
  const key = sql`lower(btrim(${column}))`;
  const rows = await db
    .select({ value: sql<string>`min(btrim(${column}))` })
    .from(transactions)
    .where(and(notDeleted, sql`btrim(${column}) <> ''`))
    .groupBy(key)
    .orderBy(key);
  return rows.map((r) => r.value);
}
