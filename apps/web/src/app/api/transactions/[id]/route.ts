import { NextResponse, type NextRequest } from "next/server";
import { and, eq, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  accounts,
  automations,
  categories,
  institutions,
  internalTransfers,
  products,
  transactions,
  type BillingStatus,
  type TransferStatus,
} from "@/lib/db/schema";
import {
  displayDescription,
  newestTransactionsFirst,
  notDeleted,
  PRODUCT_TRANSACTIONS_LIMIT,
} from "@/lib/db/transactions";
import { UUID_RE } from "@/lib/monitors/validate";
import type { ProductKind } from "@chanchito/product-model";
import {
  locationFromColumns,
  locationToColumns,
  validateLocationInput,
  type TransactionLocation,
} from "@/lib/transaction-location";
import { failureBody, readJsonBody } from "@/lib/api/validation";
import { recompute } from "@/lib/automations/db";
import { isCheckViolation } from "@/lib/management";
import { updateTransactionSchema } from "@/lib/api/schemas";
import {
  effectiveBillingStatus,
  listedBillingCycle,
  type BillingCycleInput,
  type TransactionBilling,
} from "@/lib/card-billing";
import { santiagoDay } from "@/lib/rates";

/** Named by the V059 trigger that guards the assigned rubro. */
const ASSIGNED_MERCHANT_CATEGORY_CONSTRAINT = "chk_transactions_assigned_merchant_category";

// Next 16: dynamic segment params arrive as a Promise on the context arg.
type Context = { params: Promise<{ id: string }> };

/** One transaction with the product, institution and category it belongs to. */
export interface TransactionDetail {
  id: string;
  productId: string;
  categoryId: string | null;
  /** The scraped (or manual) original, kept immutable for scraped rows (V034). */
  description: string;
  /** The one-time override the user set, or null; `description` otherwise. */
  customDescription: string | null;
  /** What to show: the custom override when set, else `description` (V034). */
  displayDescription: string;
  /** Signed amount in the product's currency: negative = expense. */
  amount: number;
  /** Plain YYYY-MM-DD dates. */
  transactionDate: string;
  accountingDate: string | null;
  scheduledMonth: string | null;
  source: string;
  externalId: string | null;
  isInternalTransfer: boolean;
  isManuallyCategorized: boolean;
  notes: string | null;
  /** Where it happened, when known (V025); null when no field is set. */
  location: TransactionLocation | null;
  /** The user set or cleared the location; scrapers no longer touch it. */
  locationIsManual: boolean;
  /** What the merchant charged in its own currency (V054), signed like
   *  `amount`; both null when the source did not report it. */
  originalAmount: number | null;
  originalCurrency: string | null;
  /** ISO timestamps. */
  createdAt: string;
  updatedAt: string;
  product: {
    id: string;
    name: string;
    kind: ProductKind;
    slug: string;
    currency: string;
  };
  institution: { id: string; name: string; slug: string };
  /** `parentName` is the top-level category of a subcategory (V046). */
  category: { id: string; name: string; parentName: string | null } | null;
  /** The internal transfer that links this row (V028), and on which side:
   *  "from" = its outgoing leg, "to" = its incoming leg. `autoLinked`: the
   *  suggestions linked it on their own (V032). */
  transfer: {
    id: string;
    description: string;
    amount: number;
    transferDate: string;
    status: TransferStatus;
    side: "from" | "to";
    autoLinked: boolean;
  } | null;
  /** A credit card movement's effective billing status, the one its card's
   *  movement list shows (lib/card-billing); null on other kinds or when
   *  nothing tells it. */
  billing: TransactionBilling | null;
  /** The ISO 18245 merchant category code (4 digits) the source reported
   *  (V055), or null. */
  merchantCategoryCode: string | null;
  /** Its Spanish label (merchant_category_label: the code's row or its
   *  network range), or null when unknown or there is no code. */
  merchantCategoryLabel: string | null;
  /** The rubro assigned while the source reported none (V059), by hand or by
   *  an automation, and its label; inactive once `merchantCategoryCode` is set. */
  assignedMerchantCategoryCode: string | null;
  assignedMerchantCategoryLabel: string | null;
  /** The user set or cleared the assigned rubro; automations leave it alone. */
  assignedMerchantCategoryIsManual: boolean;
  /** The automation that assigned it; `name` is null once it was deleted. */
  assignedMerchantCategoryAutomation: { id: string; name: string | null } | null;
  /** A movement the source has not confirmed yet (V055). */
  isPending: boolean;
}

const detailColumns = {
  id: transactions.id,
  productId: transactions.productId,
  categoryId: transactions.categoryId,
  description: transactions.description,
  customDescription: transactions.customDescription,
  displayDescription: displayDescription,
  amount: transactions.amount,
  transactionDate: transactions.transactionDate,
  accountingDate: transactions.accountingDate,
  scheduledMonth: transactions.scheduledMonth,
  source: transactions.source,
  externalId: transactions.externalId,
  isInternalTransfer: transactions.isInternalTransfer,
  isManuallyCategorized: transactions.isManuallyCategorized,
  notes: transactions.notes,
  locationName: transactions.locationName,
  locationCity: transactions.locationCity,
  locationCountry: transactions.locationCountry,
  locationLatitude: transactions.locationLatitude,
  locationLongitude: transactions.locationLongitude,
  locationIsManual: transactions.locationIsManual,
  billingStatus: transactions.billingStatus,
  statementDate: transactions.statementDate,
  merchantCategoryCode: transactions.merchantCategoryCode,
  merchantCategoryLabel: sql<string | null>`merchant_category_label(${transactions.merchantCategoryCode})`,
  assignedMerchantCategoryCode: transactions.assignedMerchantCategoryCode,
  assignedMerchantCategoryLabel: sql<string | null>`merchant_category_label(${transactions.assignedMerchantCategoryCode})`,
  assignedMerchantCategoryIsManual: transactions.assignedMerchantCategoryIsManual,
  assignedMerchantCategoryAutomationId: transactions.assignedMerchantCategoryAutomationId,
  assignedMerchantCategoryAutomationName: automations.name,
  isPending: transactions.isPending,
  originalAmount: transactions.originalAmount,
  originalCurrency: transactions.originalCurrency,
  createdAt: transactions.createdAt,
  updatedAt: transactions.updatedAt,
  productName: products.name,
  productKind: products.kind,
  productSlug: products.slug,
  productCurrency: products.currency,
  productAttributes: products.attributes,
  productMetrics: products.metrics,
  institutionId: institutions.id,
  institutionName: institutions.name,
  institutionSlug: institutions.slug,
  categoryName: categories.name,
  categoryParentName: sql<string | null>`(SELECT p.name FROM categories p WHERE p.id = ${categories.parentId})`,
};

/**
 * GET /api/transactions/[id]: the full transaction row joined with its
 * product, institution, (optional) category and the internal transfer that
 * links it, if any, plus a credit card movement's billing status. 400
 * `{ error, field }` on a malformed id, 404 `{ error }` when no transaction
 * has that id.
 */
export async function GET(_request: Request, { params }: Context) {
  const { id } = await params;
  if (!UUID_RE.test(id)) {
    return NextResponse.json(
      { error: "Invalid transaction id", field: "id" },
      { status: 400 }
    );
  }

  try {
    return await loadTransactionDetail(id);
  } catch (error) {
    console.error("GET /api/transactions/[id] failed:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

async function loadTransactionDetail(id: string) {
  const [row] = await db
    .select(detailColumns)
    .from(transactions)
    .innerJoin(products, eq(transactions.productId, products.id))
    .innerJoin(accounts, eq(products.accountId, accounts.id))
    .innerJoin(institutions, eq(accounts.institutionId, institutions.id))
    .leftJoin(categories, eq(transactions.categoryId, categories.id))
    .leftJoin(
      automations,
      eq(transactions.assignedMerchantCategoryAutomationId, automations.id)
    )
    // A soft-deleted row (V033) is gone as far as the dashboard is concerned.
    .where(and(eq(transactions.id, id), notDeleted))
    .limit(1);

  if (!row) {
    return NextResponse.json(
      { error: "Transaction not found" },
      { status: 404 }
    );
  }

  const [[link], billing] = await Promise.all([
    db
      .select({
        id: internalTransfers.id,
        description: internalTransfers.description,
        amount: internalTransfers.amount,
        transferDate: internalTransfers.transferDate,
        status: internalTransfers.status,
        autoLinked: internalTransfers.autoLinked,
        fromTransactionId: internalTransfers.fromTransactionId,
      })
      .from(internalTransfers)
      .where(
        or(
          eq(internalTransfers.fromTransactionId, id),
          eq(internalTransfers.toTransactionId, id)
        )
      )
      .limit(1),
    row.productKind === "credit_card" ? cardMovementBilling(row) : null,
  ]);

  const detail: TransactionDetail = {
    id: row.id,
    productId: row.productId,
    categoryId: row.categoryId,
    description: row.description,
    customDescription: row.customDescription,
    displayDescription: row.displayDescription,
    amount: row.amount,
    transactionDate: row.transactionDate,
    accountingDate: row.accountingDate,
    scheduledMonth: row.scheduledMonth,
    source: row.source,
    externalId: row.externalId,
    isInternalTransfer: row.isInternalTransfer,
    isManuallyCategorized: row.isManuallyCategorized,
    notes: row.notes,
    location: locationFromColumns(row),
    locationIsManual: row.locationIsManual,
    originalAmount: row.originalAmount,
    originalCurrency: row.originalCurrency,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    product: {
      id: row.productId,
      name: row.productName,
      kind: row.productKind,
      slug: row.productSlug,
      currency: row.productCurrency,
    },
    institution: {
      id: row.institutionId,
      name: row.institutionName,
      slug: row.institutionSlug,
    },
    // Left join: a missing category comes back as a null name.
    category:
      row.categoryId && row.categoryName !== null
        ? {
            id: row.categoryId,
            name: row.categoryName,
            parentName: row.categoryParentName ?? null,
          }
        : null,
    transfer: link
      ? {
          id: link.id,
          description: link.description,
          amount: link.amount,
          transferDate: link.transferDate,
          status: link.status,
          side: link.fromTransactionId === row.id ? "from" : "to",
          autoLinked: link.autoLinked,
        }
      : null,
    billing,
    merchantCategoryCode: row.merchantCategoryCode ?? null,
    merchantCategoryLabel: row.merchantCategoryLabel ?? null,
    assignedMerchantCategoryCode: row.assignedMerchantCategoryCode ?? null,
    assignedMerchantCategoryLabel: row.assignedMerchantCategoryLabel ?? null,
    assignedMerchantCategoryIsManual: row.assignedMerchantCategoryIsManual ?? false,
    // No FK (V052): deleting an automation with a recompute leaves its id on
    // rows whose source code made the assigned rubro inactive.
    assignedMerchantCategoryAutomation: row.assignedMerchantCategoryAutomationId
      ? {
          id: row.assignedMerchantCategoryAutomationId,
          name: row.assignedMerchantCategoryAutomationName ?? null,
        }
      : null,
    isPending: row.isPending ?? false,
  };
  return NextResponse.json(detail);
}

/**
 * A credit card movement's effective billing status, against the cycle its
 * card's movement list resolves: that cycle can rest on the newest statement
 * date among the listed movements (when the card's metrics carry none), so
 * this reads the same newest PRODUCT_TRANSACTIONS_LIMIT rows the product
 * route lists.
 */
async function cardMovementBilling(row: {
  productId: string;
  productAttributes: BillingCycleInput["attributes"];
  productMetrics: BillingCycleInput["metrics"];
  transactionDate: string;
  billingStatus: BillingStatus | null;
  statementDate: string | null;
}): Promise<TransactionBilling | null> {
  const listed = await db
    .select({ statementDate: transactions.statementDate })
    .from(transactions)
    .where(and(eq(transactions.productId, row.productId), notDeleted))
    .orderBy(...newestTransactionsFirst)
    .limit(PRODUCT_TRANSACTIONS_LIMIT);
  const cycle = listedBillingCycle({
    attributes: row.productAttributes,
    metrics: row.productMetrics,
    transactions: listed,
    today: santiagoDay(new Date()),
  });
  return effectiveBillingStatus(row, cycle);
}

// Columns of the transactions table that PATCH may write, by name, so an
// update can be built from only the fields the body carries.
type TransactionUpdate = Partial<{
  description: string;
  customDescription: string | null;
  amount: number;
  transactionDate: string;
  categoryId: string | null;
  isManuallyCategorized: boolean;
  scheduledMonth: string | null;
  isInternalTransfer: boolean;
  productId: string;
  notes: string | null;
  locationName: string | null;
  locationCity: string | null;
  locationCountry: string | null;
  locationLatitude: number | null;
  locationLongitude: number | null;
  locationIsManual: boolean;
  assignedMerchantCategoryCode: string | null;
  assignedMerchantCategoryIsManual: boolean;
  assignedMerchantCategoryAutomationId: string | null;
  updatedAt: Date;
}>;

/**
 * PATCH /api/transactions/[id]: edit a transaction. The body is a non-empty
 * subset of `description`, `customDescription`, `amount` (signed CLP; negative =
 * expense), `transactionDate`, `scheduledMonth` (null unassigns it), `categoryId`
 * (null clears the category), `isInternalTransfer`, `productId`, `notes`,
 * `location` and `assignedMerchantCategoryCode`.
 *
 * `notes` is the user's free-text note, on manual and scraped rows alike (the
 * scrapers never write it, so it survives re-scrapes): it is trimmed, and a
 * blank string or null clears it.
 *
 * Description redirect (V034): a scraped row (one with an `external_id`) keeps
 * its `description` as the immutable bank text, so an edit to `description`
 * lands on `custom_description` instead (the one-time override); a manual row
 * (no `external_id`) edits `description` directly. An explicit
 * `customDescription` always writes the override (null clears it, restoring the
 * original) and wins when both are present. Either one preloads the row's
 * `external_id` to pick the target, so a missing/deleted row 404s before the
 * write. An edit to a field automations match on (original description,
 * amount, date, product, location, assigned rubro) re-applies them to the row.
 *
 * `location` keeps the contract the detail panel's location field relies on:
 * `{ name?, city?, country?, latitude?, longitude? } | null` replaces the
 * stored location as a whole (an omitted field is cleared, `null` clears it)
 * and marks it as the user's, so later scrapes leave it alone. `categoryId`
 * also sets `is_manually_categorized`, clearing it (null) included, so
 * automations never fill or override the user's choice.
 *
 * `assignedMerchantCategoryCode` assigns a rubro (a 4-digit code that
 * merchant_category_code_is_known accepts) to a row whose source reported
 * none, or clears it with null (V059). It is refused with 400 on the field
 * when the row has a source code or the code is not known. Set or cleared,
 * the choice is the user's: automations never fill it again.
 *
 * Response contract: a location-only body returns `{ location, locationIsManual }`
 * (what `TransactionLocationField` reads); any body with another field returns
 * the full refreshed `TransactionDetail` (which also carries `location` and
 * `locationIsManual`). A soft-deleted row (V033) is not editable.
 *
 * 400 `{ error, field?, issues? }` on a malformed id or invalid field;
 * 404 `{ error }` for an unknown or deleted id; 200 on success.
 */
export async function PATCH(request: NextRequest, { params }: Context) {
  const { id } = await params;
  if (!UUID_RE.test(id)) {
    return NextResponse.json(
      { error: "Invalid transaction id", field: "id" },
      { status: 400 }
    );
  }

  const read = await readJsonBody(request);
  if (!read.ok) return read.response;
  const parsed = updateTransactionSchema.safeParse(read.body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path.map(String).join(".") || undefined;
    return NextResponse.json(
      failureBody({ error: issue?.message ?? "Invalid request", field }),
      { status: 400 }
    );
  }
  const body = parsed.data;

  const update: TransactionUpdate = { updatedAt: new Date() };

  try {
    // A `description` or `customDescription` edit needs the row's external_id to
    // route it (V034): a scraped row keeps `description` immutable. Only these
    // bodies preload it, so an unrelated edit keeps its current query sequence.
    if (body.description !== undefined || body.customDescription !== undefined) {
      const [row] = await db
        .select({ externalId: transactions.externalId })
        .from(transactions)
        .where(and(eq(transactions.id, id), notDeleted))
        .limit(1);
      if (!row) {
        return NextResponse.json(
          { error: "Transaction not found" },
          { status: 404 }
        );
      }
      if (body.customDescription !== undefined) {
        update.customDescription = body.customDescription;
      } else if (body.description !== undefined) {
        const scraped = row.externalId !== null && row.externalId !== "";
        if (scraped) {
          update.customDescription = body.description;
        } else {
          update.description = body.description;
        }
      }
    }

    if (body.amount !== undefined) update.amount = body.amount;
    if (body.transactionDate !== undefined)
      update.transactionDate = body.transactionDate;
    if (body.scheduledMonth !== undefined)
      update.scheduledMonth = body.scheduledMonth;
    if (body.isInternalTransfer !== undefined)
      update.isInternalTransfer = body.isInternalTransfer;
    if (body.productId !== undefined) update.productId = body.productId;
    if ("notes" in body) update.notes = body.notes ?? null;
    if ("categoryId" in body) {
      update.categoryId = body.categoryId ?? null;
      // Choosing a category, or "Sin categoría", is manual: automations never
      // override it, even when this same edit triggers a recompute.
      update.isManuallyCategorized = true;
    }

    if (body.assignedMerchantCategoryCode !== undefined) {
      const code = body.assignedMerchantCategoryCode;
      const [row] = await db
        .select({
          sourceCode: transactions.merchantCategoryCode,
          known: sql<boolean>`merchant_category_code_is_known(${code})`,
        })
        .from(transactions)
        .where(and(eq(transactions.id, id), notDeleted))
        .limit(1);
      if (!row) {
        return NextResponse.json(
          { error: "Transaction not found" },
          { status: 404 }
        );
      }
      const refusal =
        row.sourceCode !== null
          ? "The transaction's source already reports its merchant category code"
          : code !== null && !row.known
            ? "Unknown merchant category code"
            : null;
      if (refusal) {
        return NextResponse.json(
          failureBody({ error: refusal, field: "assignedMerchantCategoryCode" }),
          { status: 400 }
        );
      }
      // Set explicitly: re-saving the code an automation assigned changes no
      // value, so the V059 manual-edit trigger would not claim it.
      update.assignedMerchantCategoryCode = code;
      update.assignedMerchantCategoryIsManual = true;
      update.assignedMerchantCategoryAutomationId = null;
    }

    const locationInBody = "location" in body;
    let location: TransactionLocation | null = null;
    if (locationInBody) {
      const result = validateLocationInput(body.location);
      if (!result.ok) {
        return NextResponse.json(
          { error: result.error, field: result.field },
          { status: result.status }
        );
      }
      location = result.value;
      Object.assign(update, locationToColumns(location));
      update.locationIsManual = true;
    }

    // A location-only body keeps the lightweight response the panel's location
    // field consumes; any other field means the caller wants the full row back.
    const locationOnly = locationInBody && Object.keys(body).length === 1;

    // Automations match on these fields, so editing one re-applies them to the
    // row in the same transaction (V052 materializes their results).
    const matchedFieldEdited =
      update.description !== undefined ||
      update.amount !== undefined ||
      update.transactionDate !== undefined ||
      update.productId !== undefined ||
      update.assignedMerchantCategoryCode !== undefined ||
      locationInBody;
    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(transactions)
        .set(update)
        // Never edit a soft-deleted row.
        .where(and(eq(transactions.id, id), notDeleted))
        .returning({ id: transactions.id });
      if (row && matchedFieldEdited) await recompute(tx, [id]);
      return row;
    });
    if (!updated) {
      return NextResponse.json(
        { error: "Transaction not found" },
        { status: 404 }
      );
    }
    if (locationOnly) {
      return NextResponse.json({ location, locationIsManual: true });
    }
    return await loadTransactionDetail(id);
  } catch (error) {
    // A scrape filled the source code between the check above and the write.
    if (isCheckViolation(error, ASSIGNED_MERCHANT_CATEGORY_CONSTRAINT)) {
      return NextResponse.json(
        failureBody({
          error: "The transaction's source already reports its merchant category code",
          field: "assignedMerchantCategoryCode",
        }),
        { status: 400 }
      );
    }
    console.error("PATCH /api/transactions/[id] failed:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

/**
 * DELETE /api/transactions/[id]: remove a transaction. An imported row (one
 * with an `external_id`: scraper or CSV) is soft-deleted (`deleted_at = now()`)
 * so it keeps its (product_id, external_id) key and a re-scrape or re-import
 * skips it instead of bringing it back (V033). A manual row (no `external_id`)
 * is hard-deleted, since nothing can re-import it.
 *
 * 400 `{ error, field }` on a malformed id; 404 `{ error }` for an unknown or
 * already-deleted id; 200 `{ ok: true, softDeleted }` on success.
 */
export async function DELETE(_request: Request, { params }: Context) {
  const { id } = await params;
  if (!UUID_RE.test(id)) {
    return NextResponse.json(
      { error: "Invalid transaction id", field: "id" },
      { status: 400 }
    );
  }

  try {
    const [row] = await db
      .select({ externalId: transactions.externalId })
      .from(transactions)
      .where(and(eq(transactions.id, id), notDeleted))
      .limit(1);
    if (!row) {
      return NextResponse.json(
        { error: "Transaction not found" },
        { status: 404 }
      );
    }

    const softDelete = row.externalId !== null && row.externalId !== "";
    if (softDelete) {
      await db
        .update(transactions)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(eq(transactions.id, id));
    } else {
      await db.delete(transactions).where(eq(transactions.id, id));
    }
    return NextResponse.json({ ok: true, softDeleted: softDelete });
  } catch (error) {
    console.error("DELETE /api/transactions/[id] failed:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
