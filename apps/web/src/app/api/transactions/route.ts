import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  accounts,
  institutions,
  products,
  transactions,
} from "@/lib/db/schema";
import { resolveProductId } from "@/lib/db/resolve";
import {
  belowTransaction,
  descriptionMatches,
  displayDescription,
  inCategoryScope,
  inRubroScope,
  notDeleted,
  pagedTransactionsOrder,
} from "@/lib/db/transactions";
import { eq, and, gte, isNull, lte } from "drizzle-orm";
import { UNCATEGORIZED_PARAM } from "@/lib/category-spend";
import { parseSearchParams, withJsonBody } from "@/lib/api/validation";
import {
  createTransactionSchema,
  listTransactionsQuerySchema,
  monthStart,
} from "@/lib/api/schemas";
import {
  locationToColumns,
  validateLocationInput,
} from "@/lib/transaction-location";

/** GET /api/transactions: list transactions, newest first. Optional filters,
 *  all combined: `month` (budget month, scheduled_month), `from`/`to`
 *  (inclusive transaction_date), `productId`, `institution` (slug),
 *  `categoryId` (a uuid, which takes in its subcategories' rows too, or
 *  `none` for uncategorized rows), `rubro` (group slugs, 4-digit codes or
 *  `none`, comma-separated; see lib/rubro-filter) and `q` (every word
 *  in the display or the raw description, ignoring case and accents; see
 *  lib/transaction-search). `after` (the last row held, see
 *  lib/transactions-page) resumes the list right below that row and `limit` is
 *  the page size. */
export async function GET(request: NextRequest) {
  const query = parseSearchParams(
    request.nextUrl.searchParams,
    listTransactionsQuerySchema
  );
  if (!query.ok) return query.response;
  const { month, from, to, institution, categoryId, rubro, q, after, limit } =
    query.data;
  const productId = query.data.productId ?? query.data.accountId;

  // Soft-deleted rows (V033) never appear in any dashboard list.
  const conditions = [notDeleted];
  if (month) {
    conditions.push(eq(transactions.scheduledMonth, month));
  }
  if (from) conditions.push(gte(transactions.transactionDate, from));
  if (to) conditions.push(lte(transactions.transactionDate, to));
  if (productId) {
    conditions.push(eq(transactions.productId, productId));
  }
  if (institution) conditions.push(eq(institutions.slug, institution));
  if (categoryId === UNCATEGORIZED_PARAM) {
    conditions.push(isNull(transactions.categoryId));
  } else if (categoryId) {
    conditions.push(inCategoryScope(categoryId));
  }
  const rubros = rubro && inRubroScope(rubro);
  if (rubros) conditions.push(rubros);
  const search = descriptionMatches(q);
  if (search) conditions.push(search);

  if (after) conditions.push(belowTransaction(after));

  const rows = await db
    .select({
      id: transactions.id,
      // Show the custom override when set, else the scraped text (V034).
      description: displayDescription,
      amount: transactions.amount,
      transactionDate: transactions.transactionDate,
      scheduledMonth: transactions.scheduledMonth,
      source: transactions.source,
      productId: transactions.productId,
      // `amount` is in this currency; only CLP rows may be summed as pesos.
      currency: products.currency,
      categoryId: transactions.categoryId,
      isInternalTransfer: transactions.isInternalTransfer,
      // A card authorization not settled yet (V055); the lists badge it.
      isPending: transactions.isPending,
      notes: transactions.notes,
      originalAmount: transactions.originalAmount,
      originalCurrency: transactions.originalCurrency,
      createdAt: transactions.createdAt,
    })
    .from(transactions)
    .innerJoin(products, eq(transactions.productId, products.id))
    // Both links are NOT NULL, so these joins drop no row.
    .innerJoin(accounts, eq(products.accountId, accounts.id))
    .innerJoin(institutions, eq(accounts.institutionId, institutions.id))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(...pagedTransactionsOrder)
    .limit(limit);

  return NextResponse.json(rows);
}

/** POST /api/transactions: create a manual transaction. An optional
 *  `location` ({ name?, city?, country?, latitude?, longitude? }) is validated
 *  like PATCH /api/transactions/[id] does; 400 `{ error, field }` when not. */
export const POST = withJsonBody(createTransactionSchema, async (body) => {
  const { description, amount, transactionDate, scheduledMonth, notes } = body;
  const productId = body.productId ?? body.accountId;

  const location = validateLocationInput(body.location ?? null);
  if (!location.ok) {
    return NextResponse.json(
      { error: location.error, field: location.field },
      { status: location.status }
    );
  }

  // If no product specified, resolve or create the manual-entry product
  const resolvedProductId =
    productId ?? (await resolveProductId("manual", "checking"));

  const [created] = await db
    .insert(transactions)
    .values({
      productId: resolvedProductId,
      description,
      amount,
      transactionDate,
      scheduledMonth: scheduledMonth ?? monthStart(transactionDate),
      source: "manual",
      notes: notes ?? null,
      ...locationToColumns(location.value),
      // A location typed in by the user is theirs, like one set via PATCH.
      locationIsManual: location.value !== null,
    })
    .returning();

  return NextResponse.json(created, { status: 201 });
});
