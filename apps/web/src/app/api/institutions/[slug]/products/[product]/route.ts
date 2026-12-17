import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { failureBody } from "@/lib/api/validation";
import {
  institutions,
  accounts,
  exchangeRateObservations,
  products,
  productPrices,
  productSnapshots,
  transactions,
} from "@/lib/db/schema";
import { and, eq, desc, isNull } from "drizzle-orm";
import {
  displayDescription,
  newestTransactionsFirst,
  notDeleted,
  PRODUCT_TRANSACTIONS_LIMIT,
} from "@/lib/db/transactions";
import {
  rateInfoFor,
  ratesFor,
  santiagoDay,
  toClp,
  type RateInfo,
} from "@/lib/rates";
import { getRateBook } from "@/lib/rate-book";
import { isRetiredGhost } from "@/lib/retired-products";
import {
  isUniqueViolation,
  planProductUpdate,
  validateProductPatch,
  isUndefinedTable,
} from "@/lib/management";
import type { ProductKind, ProductMetrics } from "@/lib/db/schema";
import { formatLocationText } from "@/lib/transaction-location";
import { productTicker, type ProductPricePoint } from "@/lib/price-history";
import { summarizeBilling, type TransactionBilling } from "@/lib/card-billing";
import {
  INSTITUTION_FX_MAX_DAYS,
  toExchangeRateHistory,
  type ExchangeRateHistory,
} from "@/lib/institution-fx-history";

// Next 16: dynamic segment params arrive as a Promise on the context arg.
type Context = { params: Promise<{ slug: string; product: string }> };

/** Cap the returned history so a long-lived product can't bloat the page. */
const MAX_HISTORY_POINTS = 500;
/** Cap the returned daily closes (most recent kept): about five years of
 *  trading days. */
const MAX_PRICE_POINTS = 1300;

export interface ProductHistoryPoint {
  /** ISO timestamp of the observation. */
  asOf: string;
  /** Balance in the product's own currency. */
  balance: number;
  /** Balance converted to CLP with the product's current rate (see
   *  `product.exchangeRate`); null when unconvertible. */
  balanceClp: number | null;
  /** Full typed metrics payload at `asOf` (empty object when unknown). */
  metrics: ProductMetrics | Record<string, never>;
}

export interface ProductTransaction {
  id: string;
  /** What to show: the custom override or alias, else the scraped text. */
  description: string;
  /** The scraped (or manual) text, which a search also matches. */
  rawDescription: string;
  /** Signed amount in the product's currency: negative = expense, positive = income. */
  amount: number;
  /** Plain YYYY-MM-DD. */
  transactionDate: string;
  source: string;
  /** Source dedup key (the institution's operation id for some sources). */
  externalId: string | null;
  /** "Lugar · Ciudad, País" when a location is stored (V025), else null. */
  location: string | null;
  /** Linked to an internal transfer: left out of Ingresos/Gastos, still part
   *  of the balance. */
  isInternalTransfer: boolean;
  /** A movement the source has not confirmed yet (V055). */
  isPending: boolean;
  /** A credit card movement's effective billing status (lib/card-billing);
   *  null on other kinds or when nothing tells it. */
  billing: TransactionBilling | null;
}

/** The product this one hangs from (debit card -> checking, línea -> cta. cte.). */
export interface ProductParent {
  id: string;
  institutionSlug: string;
  slug: string;
  name: string;
  kind: ProductKind;
  currency: string;
}

/**
 * GET /api/institutions/[slug]/products/[product] — one product by its
 * institution-unique slug, with its balance-over-time history from
 * `product_snapshots` (most recent first, capped at MAX_HISTORY_POINTS) and
 * its latest PRODUCT_TRANSACTIONS_LIMIT transactions (`transactionsTruncated`
 * says whether older ones were left out). `prices` are a stock's daily closes
 * from `product_prices`, oldest first (the latest MAX_PRICE_POINTS); empty for
 * a product without a ticker. `product.exchangeRate` is the rate its
 * CLP figures use (institution/product override or provider, with staleness;
 * see lib/rates); `exchangeRateHistory` is the daily history of that rate's
 * institution or product scope (V057, oldest first, the latest
 * INSTITUTION_FX_MAX_DAYS), null for provider rates or no observations.
 * `billing` is a credit card's billing cycle, latest statement
 * and billed / unbilled totals as of today in Santiago, null for any other
 * kind; each transaction carries its effective billing status (see
 * lib/card-billing). Returns 404 when the institution or the product is
 * unknown.
 */
export async function GET(_request: Request, { params }: Context) {
  const { slug, product } = await params;

  const [row] = await db
    .select({
      institutionId: institutions.id,
      institutionSlug: institutions.slug,
      institutionName: institutions.name,
      institutionKind: institutions.kind,
      institutionCountry: institutions.country,
      institutionUrl: institutions.url,
      accountId: accounts.id,
      accountName: accounts.name,
      productId: products.id,
      parentProductId: products.parentProductId,
      kind: products.kind,
      productName: products.name,
      productDefaultName: products.defaultName,
      productSlug: products.slug,
      currency: products.currency,
      currentBalance: products.currentBalance,
      balanceAsOf: products.balanceAsOf,
      externalRef: products.externalRef,
      attributes: products.attributes,
      metrics: products.metrics,
      isActive: products.isActive,
      displayOrder: products.displayOrder,
    })
    .from(products)
    .innerJoin(accounts, eq(products.accountId, accounts.id))
    .innerJoin(institutions, eq(accounts.institutionId, institutions.id))
    .where(and(eq(institutions.slug, slug), eq(products.slug, product)))
    .limit(1);

  // A retired roll-up ghost is kept in the database but has no data left; the
  // UI treats it as nonexistent (see lib/retired-products), so its direct URL
  // gets the same 404 as an unknown slug instead of an empty dashboard.
  if (!row || isRetiredGhost(row)) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  // Only a product with a ticker (a stock position) has a price history.
  const ticker = productTicker(row.attributes);

  const [snapshots, txns, priceRows, book, parent] = await Promise.all([
    db
      .select({
        balance: productSnapshots.balance,
        metrics: productSnapshots.metrics,
        asOf: productSnapshots.asOf,
      })
      .from(productSnapshots)
      .where(eq(productSnapshots.productId, row.productId))
      .orderBy(desc(productSnapshots.asOf))
      .limit(MAX_HISTORY_POINTS),
    db
      .select({
        id: transactions.id,
        // Show the custom override when set, else the scraped text (V034).
        description: displayDescription,
        rawDescription: transactions.description,
        amount: transactions.amount,
        transactionDate: transactions.transactionDate,
        source: transactions.source,
        externalId: transactions.externalId,
        isInternalTransfer: transactions.isInternalTransfer,
        isPending: transactions.isPending,
        locationName: transactions.locationName,
        locationCity: transactions.locationCity,
        locationCountry: transactions.locationCountry,
        billingStatus: transactions.billingStatus,
        statementDate: transactions.statementDate,
        originalAmount: transactions.originalAmount,
        originalCurrency: transactions.originalCurrency,
      })
      .from(transactions)
      // displayDescription resolves an alias against products.currency (V035),
      // so this list must join products even though it filters by product id.
      .innerJoin(products, eq(transactions.productId, products.id))
      // Soft-deleted rows (V033) drop out of the product's movement list.
      .where(
        and(eq(transactions.productId, row.productId), notDeleted)
      )
      .orderBy(...newestTransactionsFirst)
      // One extra row tells whether the cap dropped anything.
      .limit(PRODUCT_TRANSACTIONS_LIMIT + 1),
    ticker
      ? db
          .select({ date: productPrices.priceDate, price: productPrices.price })
          .from(productPrices)
          .where(eq(productPrices.productId, row.productId))
          .orderBy(desc(productPrices.priceDate))
          .limit(MAX_PRICE_POINTS)
      : [],
    getRateBook(),
    row.parentProductId ? loadParent(row.parentProductId) : null,
  ]);
  const target = {
    productId: row.productId,
    institutionSlug: row.institutionSlug,
  };
  const rates = ratesFor(book, target);

  const history: ProductHistoryPoint[] = snapshots
    // Most recent first makes the cap drop the oldest observations.
    .slice()
    .reverse()
    .map((s) => {
      const balance = Number(s.balance);
      return {
        asOf: s.asOf.toISOString(),
        balance,
        balanceClp: toClp(row.currency, balance, rates),
        metrics: s.metrics,
      };
    });

  // Most recent first makes the cap drop the oldest transactions; returned
  // ascending so the client can walk the sequence forward.
  const transactionsTruncated = txns.length > PRODUCT_TRANSACTIONS_LIMIT;
  const kept = txns.slice(0, PRODUCT_TRANSACTIONS_LIMIT).reverse();
  const listed = kept.map((t) => ({
    id: t.id,
    description: t.description,
    rawDescription: t.rawDescription,
    amount: Number(t.amount),
    transactionDate: isoDay(t.transactionDate),
    source: t.source,
    externalId: t.externalId,
    isInternalTransfer: t.isInternalTransfer,
    isPending: t.isPending ?? false,
    location: formatLocationText({
      name: t.locationName,
      city: t.locationCity,
      country: t.locationCountry,
    }),
    originalAmount: t.originalAmount,
    originalCurrency: t.originalCurrency,
  }));

  // A credit card's billing over the loaded movements; null for other kinds.
  const billing = summarizeBilling({
    kind: row.kind,
    attributes: row.attributes,
    metrics: row.metrics,
    transactions: listed.map((t, i) => ({
      amount: t.amount,
      transactionDate: t.transactionDate,
      isInternalTransfer: t.isInternalTransfer,
      billingStatus: kept[i].billingStatus,
      statementDate: kept[i].statementDate && isoDay(kept[i].statementDate),
    })),
    truncated: transactionsTruncated,
    today: santiagoDay(new Date()),
  });
  const productTransactions: ProductTransaction[] = listed.map((t, i) => ({
    ...t,
    billing: billing?.statuses[i] ?? null,
  }));

  // Newest first makes the cap drop the oldest closes; returned ascending.
  const prices: ProductPricePoint[] = priceRows
    .slice()
    .reverse()
    .map((p) => ({ date: p.date, price: Number(p.price) }));

  const currentBalance =
    row.currentBalance != null ? Number(row.currentBalance) : null;

  const exchangeRate = rateInfoFor(
    book,
    { ...target, currency: row.currency },
    new Date()
  );
  const exchangeRateHistory = await loadExchangeRateHistory(
    row.institutionId,
    row.productId,
    exchangeRate
  );

  return NextResponse.json({
    institution: {
      id: row.institutionId,
      slug: row.institutionSlug,
      name: row.institutionName,
      kind: row.institutionKind,
      country: row.institutionCountry,
      url: row.institutionUrl,
    },
    product: {
      id: row.productId,
      accountId: row.accountId,
      accountName: row.accountName,
      parentProductId: row.parentProductId,
      kind: row.kind,
      name: row.productName,
      defaultName: row.productDefaultName,
      slug: row.productSlug,
      currency: row.currency,
      currentBalance,
      currentBalanceClp:
        currentBalance != null
          ? toClp(row.currency, currentBalance, rates)
          : null,
      exchangeRate,
      balanceAsOf: row.balanceAsOf ? row.balanceAsOf.toISOString() : null,
      externalRef: row.externalRef,
      attributes: row.attributes,
      metrics: row.metrics,
      isActive: row.isActive,
      displayOrder: row.displayOrder,
    },
    parent,
    history,
    transactions: productTransactions,
    transactionsTruncated,
    billing: billing?.summary ?? null,
    prices,
    exchangeRateHistory,
  });
}

/** Plain YYYY-MM-DD of a DATE column value. */
function isoDay(value: string): string {
  return new Date(value).toISOString().slice(0, 10);
}

/** The daily observations of the scope `rate` comes from (V057); null for a
 *  provider rate or none, and null while V057 is not applied (the card is
 *  optional); any other failure propagates. */
async function loadExchangeRateHistory(
  institutionId: string,
  productId: string,
  rate: RateInfo | null
): Promise<ExchangeRateHistory | null> {
  if (rate?.scope !== "product" && rate?.scope !== "institution") return null;
  try {
    const rows = await db
      .select({
        observedOn: exchangeRateObservations.observedOn,
        rate: exchangeRateObservations.rate,
        source: exchangeRateObservations.source,
      })
      .from(exchangeRateObservations)
      .where(
        and(
          eq(exchangeRateObservations.institutionId, institutionId),
          rate.scope === "product"
            ? eq(exchangeRateObservations.productId, productId)
            : isNull(exchangeRateObservations.productId),
          eq(exchangeRateObservations.baseCurrency, rate.currency),
          eq(exchangeRateObservations.quoteCurrency, "CLP")
        )
      )
      .orderBy(desc(exchangeRateObservations.observedOn))
      .limit(INSTITUTION_FX_MAX_DAYS);
    return toExchangeRateHistory(rows, rate.scope, rate.currency, "CLP");
  } catch (error) {
    if (!isUndefinedTable(error)) throw error;
    console.error("exchange_rate_observations is missing: apply V057");
    return null;
  }
}

/** The parent product's identity for the detail page, or null when it no
 *  longer resolves (or is a retired ghost, which the UI treats as gone). */
async function loadParent(parentId: string): Promise<ProductParent | null> {
  const [parent] = await db
    .select({
      id: products.id,
      institutionSlug: institutions.slug,
      slug: products.slug,
      name: products.name,
      kind: products.kind,
      currency: products.currency,
      isActive: products.isActive,
      currentBalance: products.currentBalance,
    })
    .from(products)
    .innerJoin(accounts, eq(products.accountId, accounts.id))
    .innerJoin(institutions, eq(accounts.institutionId, institutions.id))
    .where(eq(products.id, parentId))
    .limit(1);
  if (!parent || isRetiredGhost(parent)) return null;
  return {
    id: parent.id,
    institutionSlug: parent.institutionSlug,
    slug: parent.slug,
    name: parent.name,
    kind: parent.kind,
    currency: parent.currency,
  };
}

/**
 * PATCH /api/institutions/[slug]/products/[product]: edit a product's display
 * metadata: `name`, `slug`, `parentProductId`, `isActive`, `displayOrder`
 * (see lib/management for the rules). `name: null` resets the name to the
 * product's `defaultName` (the scrapers' name, which it then follows again on
 * later scrapes); a blank string is a 400. A rename never touches the slug; a new
 * slug moves the product's page URL, while monitors keep working since they
 * reference products by uuid. A credit card also takes `statementDay` and
 * `dueDay` (1..31, null clears), merged into its attributes as
 * `statement_day` / `due_day`; any other kind gets a 400 for them. Returns the
 * product's new identity; 400 for a bad body, 404 for an unknown or retired
 * product, 409 for a taken slug or a deactivation that would hide the product.
 */
export async function PATCH(request: NextRequest, { params }: Context) {
  try {
    const { slug, product } = await params;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    const patch = validateProductPatch(body);
    if (!patch.ok) {
      return NextResponse.json(failureBody(patch), { status: patch.status });
    }

    const result = await db.transaction(async (tx) => {
      // Locking the institution serializes edits across its products, so two
      // concurrent PATCHes can't claim one slug or link two products into a
      // loop; locking the product keeps its balance (the deactivation rule)
      // and its attributes (the billing-day merge) steady against a scrape
      // landing mid-edit. NO KEY UPDATE does both without blocking the
      // scraper's inserts that reference these rows.
      const [institution] = await tx
        .select({ id: institutions.id })
        .from(institutions)
        .where(eq(institutions.slug, slug))
        .for("no key update");
      if (!institution) return null;

      const [row] = await tx
        .select({
          id: products.id,
          slug: products.slug,
          defaultName: products.defaultName,
          parentProductId: products.parentProductId,
          isActive: products.isActive,
          currentBalance: products.currentBalance,
          kind: products.kind,
          attributes: products.attributes,
        })
        .from(products)
        .innerJoin(accounts, eq(products.accountId, accounts.id))
        .where(
          and(
            eq(accounts.institutionId, institution.id),
            eq(products.slug, product)
          )
        )
        .limit(1)
        .for("no key update", { of: products });
      if (!row || isRetiredGhost(row)) return null;

      // Every product of the institution: slugs are unique across all of its
      // accounts, and parents may live under any of them.
      const institutionProducts = await tx
        .select({
          id: products.id,
          slug: products.slug,
          parentProductId: products.parentProductId,
          isActive: products.isActive,
          currentBalance: products.currentBalance,
        })
        .from(products)
        .innerJoin(accounts, eq(products.accountId, accounts.id))
        .where(eq(accounts.institutionId, institution.id));

      const plan = planProductUpdate(row, patch.value, institutionProducts);
      if (!plan.ok) return plan;

      const [updated] = await tx
        .update(products)
        .set({ ...plan.value, updatedAt: new Date() })
        .where(eq(products.id, row.id))
        .returning({
          id: products.id,
          slug: products.slug,
          name: products.name,
          defaultName: products.defaultName,
          parentProductId: products.parentProductId,
          isActive: products.isActive,
          displayOrder: products.displayOrder,
          attributes: products.attributes,
        });
      return { ok: true as const, value: updated };
    });

    if (!result) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    if (!result.ok) {
      return NextResponse.json(failureBody(result), { status: result.status });
    }
    return NextResponse.json({
      institutionSlug: slug,
      product: result.value,
    });
  } catch (error) {
    // The (account_id, slug) index backstops the institution-wide check
    // against the scraper writer minting the same slug mid-edit.
    if (isUniqueViolation(error, "uq_products_account_slug")) {
      return NextResponse.json(
        {
          error: "That slug is already used by another product of this institution",
          field: "slug",
        },
        { status: 409 }
      );
    }
    console.error(
      "PATCH /api/institutions/[slug]/products/[product] failed:",
      error
    );
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
