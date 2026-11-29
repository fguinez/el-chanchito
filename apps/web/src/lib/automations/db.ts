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

import { and, asc, count, desc, eq, inArray, isNull, not, sql, type SQL } from "drizzle-orm";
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
import { summarizeOutcomes, toActionOutcomes, type OutcomeGroup } from "./preview";
import {
  AUTOMATION_TEXT_MAX_LENGTH,
  type AutomationActions,
  type AutomationCondition,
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

/** A reference to a row that does not exist, as a 400 names it. */
export interface ReferenceFailure {
  ok: false;
  error: string;
  field: string;
}

/**
 * The first category or product id the definition names that does not exist
 * (set_category, `category in` and `product` values), with its path, or null.
 * The matching would tolerate them (a missing category is skipped, a missing
 * product never matches), but an automation that silently does nothing is a
 * typo the API should answer, as the old rules route did.
 */
export async function checkReferences(
  tx: Executor,
  definition: { conditions?: AutomationCondition[]; actions?: AutomationActions }
): Promise<ReferenceFailure | null> {
  const categoryRefs: { id: string; field: string }[] = [];
  const productRefs: { id: string; field: string }[] = [];
  if (definition.actions?.set_category !== undefined) {
    categoryRefs.push({ id: definition.actions.set_category, field: "actions.set_category" });
  }
  definition.conditions?.forEach((cond, i) => {
    if (cond.field === "category" && cond.op === "in") {
      cond.values.forEach((id, j) =>
        categoryRefs.push({ id, field: `conditions[${i}].values[${j}]` })
      );
    } else if (cond.field === "product") {
      cond.values.forEach((id, j) =>
        productRefs.push({ id, field: `conditions[${i}].values[${j}]` })
      );
    }
  });
  const known = async (ids: string[], table: typeof categories | typeof products) => {
    if (ids.length === 0) return new Set<string>();
    const rows = await tx
      .select({ id: table.id })
      .from(table)
      .where(inArray(table.id, [...new Set(ids)]));
    return new Set(rows.map((r) => r.id));
  };
  const [cats, prods] = await Promise.all([
    known(categoryRefs.map((r) => r.id), categories),
    known(productRefs.map((r) => r.id), products),
  ]);
  const missingCategory = categoryRefs.find((r) => !cats.has(r.id));
  if (missingCategory) {
    return { ok: false, error: "La categoría no existe", field: missingCategory.field };
  }
  const missingProduct = productRefs.find((r) => !prods.has(r.id));
  if (missingProduct) {
    return { ok: false, error: "El producto no existe", field: missingProduct.field };
  }
  return null;
}

/** Insert an automation; with `applyToExisting`, recompute the rows it
 *  matches so they take its actions now (only empty fields fill). A
 *  reference to a missing category or product is refused. */
export function createAutomation(
  input: CreateAutomationInput
): Promise<{ ok: true; automation: AutomationRow; changed: number } | ReferenceFailure> {
  const { applyToExisting, ...values } = input;
  return db.transaction(async (tx) => {
    const missing = await checkReferences(tx, values);
    if (missing) return missing;
    const [automation] = await tx.insert(automations).values(values).returning();
    const changed = applyToExisting ? await recompute(tx, await scopeOf(tx, automation.id)) : 0;
    return { ok: true as const, automation, changed };
  });
}

/** How long one preview query may run before Postgres cancels it (SQLSTATE
 *  57014): a broad definition over a large history must not tie up a
 *  connection while the user keeps typing. */
export const PREVIEW_STATEMENT_TIMEOUT = "5s";

/** Patch an automation (null when it does not exist). With `recompute`, the
 *  rows of its scope before and after the change are recomputed. */
export function updateAutomation(
  id: string,
  input: UpdateAutomationInput
): Promise<{ ok: true; automation: AutomationRow; changed: number } | ReferenceFailure | null> {
  const { recompute: withRecompute, ...patch } = input;
  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ id: automations.id })
      .from(automations)
      .where(eq(automations.id, id))
      .for("update");
    if (!locked) return null;
    const missing = await checkReferences(tx, patch);
    if (missing) return missing;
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
    return { ok: true as const, automation, changed };
  });
}

/** Drop `id` from every provenance column, leaving the values. Only the
 *  provenance changes, so the manual-edit trigger marks nothing manual. */
async function disown(tx: Tx, id: string): Promise<void> {
  await tx.execute(sql`
    UPDATE transactions SET
      category_automation_id = NULLIF(category_automation_id, ${id}::uuid),
      description_automation_id = NULLIF(description_automation_id, ${id}::uuid),
      notes_automation_id = NULLIF(notes_automation_id, ${id}::uuid),
      internal_transfer_automation_id = NULLIF(internal_transfer_automation_id, ${id}::uuid),
      location_automation_id = NULLIF(location_automation_id, ${id}::uuid)
    WHERE ${id}::uuid IN (category_automation_id, description_automation_id,
      notes_automation_id, internal_transfer_automation_id, location_automation_id)`);
}

/** Delete an automation (null when it does not exist). With `recompute`, the
 *  rows it owned are reset and re-applied by the others; without, they keep
 *  their values as unowned ones, so a later reapply never wipes them. */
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
    if (!withRecompute) await disown(tx, deleted.id);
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
 * and recompute use (automation_action_outcomes): the non-deleted rows it
 * matches (narrowed by `search`), how many of them at least one action would
 * change (only empty, non-manual fields fill, and a higher-ranked automation
 * keeps a field it wins), per action how many rows it would change and why
 * the others would not (with the automations that outrank it), and the
 * newest `limit` matches with each action's outcome. `selfId` previews an
 * edit: that automation's stored version is replaced by this one. Each query
 * runs under PREVIEW_STATEMENT_TIMEOUT; a cancelled one rejects with SQLSTATE
 * 57014 (see isQueryCanceled).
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
  const outcomes = sql<unknown>`automation_action_outcomes(
    ${matchMode}, ${conds}::jsonb, ${acts}::jsonb, ${priority}::integer,
    ${transactions}, ${input.selfId ?? null}::uuid)`;

  return db.transaction(async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${PREVIEW_STATEMENT_TIMEOUT}'`));
    // One pass over every match: the outcomes are computed once per row,
    // then counted per action and outcome (and outranking automation).
    const [totals] = await tx.execute<{
      match_count: number;
      would_change: number;
      groups: OutcomeGroup[] | null;
    }>(sql`
      WITH m AS MATERIALIZED (
        SELECT ${outcomes} AS outcomes FROM ${transactions} WHERE ${matches}
      ),
      o AS (
        SELECT e.value AS o FROM m, jsonb_array_elements(m.outcomes) AS e
      )
      SELECT
        (SELECT count(*)::int FROM m) AS match_count,
        (SELECT count(*)::int FROM m WHERE m.outcomes @> '[{"pending": true}]') AS would_change,
        (SELECT jsonb_agg(g) FROM (
          SELECT o->>'action' AS "action",
                 CASE WHEN (o->>'pending')::boolean THEN 'pending' ELSE o->>'reason' END AS "reason",
                 o->>'automation_id' AS "automationId",
                 o->>'automation_name' AS "automationName",
                 (o->>'automation_priority')::int AS "automationPriority",
                 count(*)::int AS "n"
          FROM o GROUP BY 1, 2, 3, 4, 5
        ) g) AS groups`);
    const rows = await tx
      .select({
        id: transactions.id,
        date: transactions.transactionDate,
        description: transactions.description,
        displayDescription,
        amount: transactions.amount,
        currency: products.currency,
        productName: products.name,
        outcomes,
      })
      .from(transactions)
      .innerJoin(products, eq(transactions.productId, products.id))
      .where(matches)
      .orderBy(
        desc(transactions.transactionDate),
        desc(transactions.createdAt),
        desc(transactions.id)
      )
      .limit(input.limit);

    return {
      matchCount: totals?.match_count ?? 0,
      wouldChangeCount: totals?.would_change ?? 0,
      actionSummary: summarizeOutcomes(actions, totals?.groups ?? []),
      sample: rows.map(({ outcomes: raw, ...row }) => {
        const parsed = toActionOutcomes(raw);
        return {
          ...row,
          amount: Number(row.amount),
          pendingActions: parsed.filter((o) => o.pending).map((o) => o.action),
          outcomes: parsed,
        };
      }),
    };
  });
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

/** Drop a category from the automations before it is deleted. An emptied
 *  `category in` drops its condition, except under match "all", where that
 *  would widen the match, so the automation is disabled instead; `scope` is
 *  every row they owned or matched, for the caller to recompute. */
export async function detachCategoryFromAutomations(
  tx: Tx,
  categoryId: string
): Promise<{ deleted: number; updated: number; disabled: number; scope: string[] }> {
  const id = categoryId.toLowerCase();
  const rows = await tx
    .select()
    .from(automations)
    .where(
      sql`${automations.actions}->>'set_category' = ${id}
        OR ${automations.conditions} @> ${JSON.stringify([
          { field: "category", op: "in", values: [id] },
        ])}::jsonb`
    )
    .for("update");
  let deleted = 0;
  let updated = 0;
  let disabled = 0;
  const scope = new Set<string>();
  for (const row of rows) {
    for (const txnId of await scopeOf(tx, row.id)) scope.add(txnId);
    const actions = { ...(row.actions as AutomationActions) };
    if (actions.set_category === id) delete actions.set_category;
    let emptied = false;
    const conditions = (row.conditions as AutomationCondition[]).flatMap((cond): AutomationCondition[] => {
      if (cond.field !== "category" || cond.op !== "in") return [cond];
      const values = cond.values.filter((v) => v !== id);
      if (values.length === 0) emptied = true;
      return values.length > 0 ? [{ ...cond, values }] : [];
    });
    if (Object.keys(actions).length === 0 || conditions.length === 0) {
      await tx.delete(automations).where(eq(automations.id, row.id));
      deleted += 1;
      continue;
    }
    const disable = emptied && row.matchMode === "all" && row.enabled;
    await tx
      .update(automations)
      .set({ actions, conditions, ...(disable ? { enabled: false } : {}), updatedAt: new Date() })
      .where(eq(automations.id, row.id));
    if (disable) disabled += 1;
    else updated += 1;
  }
  return { deleted, updated, disabled, scope: [...scope] };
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
 * category, enabled, and raised above the other automations that set a
 * category if it ranked below one. A new one ranks above every automation
 * that sets a category, as exact rules beat keyword rules before V052.
 *
 * Then every other row with that description takes the category unless it
 * was categorized by hand: rows whose category has no provenance (set before
 * V052 or by a rule since deleted) are cleared first, since recompute only
 * resets fields an automation owns; then its scope is recomputed.
 * Run it inside `db.transaction`.
 *
 * `onlyIfUncategorized` (the suggestions, whose row id may be stale) updates
 * this row only while it has no category and is not marked manual, and
 * leaves the other rows' existing categories alone too: the suggestion was
 * about uncategorized rows, so it only fills empty ones.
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

  // The rank that beats every other automation setting a category.
  const [top] = await tx
    .select({ priority: sql<number | null>`max(${automations.priority})` })
    .from(automations)
    .where(
      and(
        sql`${automations.actions} ? 'set_category'`,
        existing ? sql`${automations.id} <> ${existing.id}` : undefined
      )
    );
  const topPriority = top?.priority == null ? null : Number(top.priority);

  let automation: AutomationRow;
  if (existing) {
    [automation] = await tx
      .update(automations)
      .set({
        actions: sql`${automations.actions} || jsonb_build_object('set_category', ${categoryId}::text)`,
        enabled: true,
        priority:
          topPriority === null
            ? sql`${automations.priority}`
            : sql`greatest(${automations.priority}, ${topPriority + 1}::integer)`,
        updatedAt: new Date(),
      })
      .where(eq(automations.id, existing.id))
      .returning();
  } else {
    const draft = categoryPreset({
      description: txn.keyword,
      categoryId,
      categoryName: category.name,
      op: "exact",
      priority: topPriority === null ? 0 : topPriority + 1,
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
    if (!options.onlyIfUncategorized) {
      // Categories without provenance are not automation-owned, so recompute
      // would keep them. A plain UPDATE: the manual-edit trigger only drops
      // provenance (already NULL) and never sets is_manually_categorized.
      await tx
        .update(transactions)
        .set({ categoryId: null, updatedAt: now })
        .where(
          and(
            sql`${transactions.id} = ANY(${uuidArray(scope)})`,
            isNull(transactions.categoryAutomationId),
            not(transactions.isManuallyCategorized),
            sql`${transactions.categoryId} <> ${categoryId}::uuid`,
            sql`lower(btrim(${transactions.description})) = lower(${txn.keyword})`
          )
        );
    }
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
