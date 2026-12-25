import { and, eq, gte, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  accounts,
  institutions,
  products,
  productSnapshots,
  transactions,
} from "@/lib/db/schema";
import {
  newestTransactionsFirst,
  notDeleted,
  PRODUCT_TRANSACTIONS_LIMIT,
} from "@/lib/db/transactions";
import { summarizeBilling } from "@/lib/card-billing";
import { displayProductName } from "@/lib/product-names";
import { santiagoDay } from "@/lib/rates";
import {
  sortUpcomingPayments,
  toUpcomingPayment,
  type UpcomingPaymentsResponse,
} from "@/lib/upcoming-payments";

/** How far back an earlier reading counts as "this card reports its billing":
 *  a statement a month, with room for one that was missed. */
const REPORTED_WITHIN_DAYS = 62;

/** Whether a recent reading of the card brought a billed amount. */
async function reportedRecently(productId: string, now: Date): Promise<boolean> {
  const since = new Date(now.getTime() - REPORTED_WITHIN_DAYS * 86_400_000);
  const rows = await db
    .select({ id: productSnapshots.id })
    .from(productSnapshots)
    .where(
      and(
        eq(productSnapshots.productId, productId),
        gte(productSnapshots.asOf, since),
        sql`${productSnapshots.metrics} ->> 'billed_amount' IS NOT NULL`
      )
    )
    .limit(1);
  return rows.length > 0;
}

/** The active credit cards' payments as of `now`. Each card is summarized over
 *  the same movements its own page loads, so both show the same figures. */
export async function loadUpcomingPayments(
  now: Date
): Promise<UpcomingPaymentsResponse> {
  const today = santiagoDay(now);
  // Scrapers stop updating an inactive product's figures.
  const cards = await db
    .select({
      productId: products.id,
      institutionSlug: institutions.slug,
      institutionName: institutions.name,
      productSlug: products.slug,
      productName: products.name,
      kind: products.kind,
      currency: products.currency,
      attributes: products.attributes,
      metrics: products.metrics,
      balanceAsOf: products.balanceAsOf,
    })
    .from(products)
    .innerJoin(accounts, eq(products.accountId, accounts.id))
    .innerJoin(institutions, eq(accounts.institutionId, institutions.id))
    .where(and(eq(products.kind, "credit_card"), eq(products.isActive, true)));

  const payments = await Promise.all(
    cards.map(async (card) => {
      const rows = await db
        .select({
          amount: transactions.amount,
          transactionDate: transactions.transactionDate,
          billingStatus: transactions.billingStatus,
          statementDate: transactions.statementDate,
          isInternalTransfer: transactions.isInternalTransfer,
        })
        .from(transactions)
        .where(and(eq(transactions.productId, card.productId), notDeleted))
        .orderBy(...newestTransactionsFirst)
        // One extra row tells whether the cap dropped anything.
        .limit(PRODUCT_TRANSACTIONS_LIMIT + 1);
      const billing = summarizeBilling({
        kind: card.kind,
        attributes: card.attributes,
        metrics: card.metrics,
        transactions: rows
          .slice(0, PRODUCT_TRANSACTIONS_LIMIT)
          // Oldest first, as the card's page passes them.
          .reverse()
          .map((t) => ({ ...t, amount: Number(t.amount) })),
        truncated: rows.length > PRODUCT_TRANSACTIONS_LIMIT,
        today,
      });
      if (!billing) return null;
      const { attributes } = card;
      return toUpcomingPayment(
        {
          productId: card.productId,
          institutionSlug: card.institutionSlug,
          institutionName: card.institutionName,
          productSlug: card.productSlug,
          name: displayProductName(
            { name: card.productName, kind: card.kind, currency: card.currency },
            card.institutionName
          ),
          last4:
            attributes && "last4" in attributes
              ? (attributes.last4 ?? null)
              : null,
          currency: card.currency,
        },
        billing.summary,
        {
          readAt: card.balanceAsOf,
          reportedBefore:
            billing.summary.statement.billedAmount == null &&
            (await reportedRecently(card.productId, now)),
          now,
        }
      );
    })
  );

  return {
    asOf: today,
    payments: sortUpcomingPayments(payments.filter((p) => p != null)),
  };
}
