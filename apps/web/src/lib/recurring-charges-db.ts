// Database side of the recurring charges: the movements they are detected in,
// how far each product's data reaches, and the Presupuesto items they match.
// The rules live in lib/recurring-charges.

import { and, eq, gte, inArray, isNull, lte, max, or, sql } from "drizzle-orm";
import { KIND_INFO, PRODUCT_KINDS } from "@chanchito/product-model";
import { db } from "@/lib/db";
import {
  accounts,
  fixedExpenses,
  institutions,
  products,
  scraperRuns,
  transactions,
} from "@/lib/db/schema";
import { displayDescription } from "@/lib/db/transactions";
import { displayProductName } from "@/lib/product-names";
import { getRateBook } from "@/lib/rate-book";
import { ratesFor, santiagoDay, toClp } from "@/lib/rates";
import {
  addDays,
  detectRecurringCharges,
  HISTORY_DAYS,
  matchBudgetItems,
  type BudgetMatch,
  type ChargeRow,
  type Coverage,
  type RecurringCharge,
} from "@/lib/recurring-charges";

/** Kinds that pay for things: accounts and cards, not loans or investments. */
const SPENDING_KINDS = PRODUCT_KINDS.filter(
  (kind) =>
    ["cash", "revolving_credit"].includes(KIND_INFO[kind].family) || kind === "debit_card"
);

const ENTERED_SOURCES = ["manual", "csv_import"];

export interface RecurringChargeItem extends RecurringCharge {
  productName: string;
  institutionName: string;
  /** At today's rate; null for a currency without one. */
  monthlyClp: number | null;
  budget: BudgetMatch | null;
}

/** GET /api/recurring-charges. */
export interface RecurringChargesResponse {
  /** The Chilean calendar day the statuses were read on. */
  today: string;
  charges: RecurringChargeItem[];
}

export async function listRecurringCharges(now: Date): Promise<RecurringChargesResponse> {
  const today = santiagoDay(now);
  const [rows, productRows, runs, items, rateBook] = await Promise.all([
    db
      .select({
        id: transactions.id,
        description: transactions.description,
        label: displayDescription,
        productId: transactions.productId,
        currency: products.currency,
        amount: transactions.amount,
        date: transactions.transactionDate,
        originalAmount: transactions.originalAmount,
        originalCurrency: transactions.originalCurrency,
        source: transactions.source,
        arrivalOnly: sql<boolean>`(${transactions.isPending} OR ${transactions.isInternalTransfer} OR ${transactions.deletedAt} IS NOT NULL)`,
      })
      .from(transactions)
      .innerJoin(products, eq(transactions.productId, products.id))
      .where(
        and(
          gte(transactions.transactionDate, addDays(today, -HISTORY_DAYS)),
          lte(transactions.transactionDate, today),
          inArray(products.kind, SPENDING_KINDS),
          // A row the user deleted did arrive; one a scraper withdrew did not.
          or(isNull(transactions.deletedAt), isNull(transactions.deletedBy))
        )
      ),
    db
      .select({
        id: products.id,
        name: products.name,
        kind: products.kind,
        currency: products.currency,
        isActive: products.isActive,
        balanceAsOf: products.balanceAsOf,
        institutionName: institutions.name,
        institutionSlug: institutions.slug,
      })
      .from(products)
      .innerJoin(accounts, eq(products.accountId, accounts.id))
      .innerJoin(institutions, eq(accounts.institutionId, institutions.id)),
    // Only complete runs: a partial one may be missing this very product.
    db
      .select({
        institution: scraperRuns.institution,
        startedAt: max(scraperRuns.startedAt),
      })
      .from(scraperRuns)
      .where(eq(scraperRuns.status, "success"))
      .groupBy(scraperRuns.institution),
    db
      .select({
        id: fixedExpenses.id,
        name: fixedExpenses.name,
        amount: fixedExpenses.amount,
        activeFrom: fixedExpenses.activeFrom,
        activeTo: fixedExpenses.activeTo,
      })
      .from(fixedExpenses),
    getRateBook(),
  ]);

  const chargeRows: ChargeRow[] = rows.map(({ source, ...row }) => ({
    ...row,
    scraped: !ENTERED_SOURCES.includes(source),
  }));
  const lastRun = new Map(
    runs.map((run) => [run.institution, santiagoDay(run.startedAt!)])
  );
  const lastEntered = new Map<string, string>();
  for (const row of chargeRows) {
    if (row.scraped || row.date <= (lastEntered.get(row.productId) ?? "")) continue;
    lastEntered.set(row.productId, row.date);
  }
  const coverage = new Map<string, Coverage>(
    productRows.map((product) => {
      const run = product.isActive ? (lastRun.get(product.institutionSlug) ?? null) : null;
      const read = product.balanceAsOf && santiagoDay(product.balanceAsOf);
      return [
        product.id,
        {
          scraped: run && read && read < run ? read : run,
          entered: lastEntered.get(product.id) ?? null,
        },
      ];
    })
  );

  const productOf = new Map(productRows.map((product) => [product.id, product]));
  const charges = detectRecurringCharges(chargeRows, { today, coverage }).map((charge) => {
    const product = productOf.get(charge.productId)!;
    const rates = ratesFor(rateBook, {
      productId: product.id,
      institutionSlug: product.institutionSlug,
    });
    const clp = toClp(charge.currency, charge.monthly, rates);
    return {
      ...charge,
      productName: displayProductName(product, product.institutionName),
      institutionName: product.institutionName,
      monthlyClp: clp === null ? null : Math.round(clp),
    };
  });
  const budget = matchBudgetItems(charges, items, today);
  return {
    today,
    charges: charges
      .map((charge) => ({ ...charge, budget: budget.get(charge.id) ?? null }))
      .sort((a, b) => (b.monthlyClp ?? 0) - (a.monthlyClp ?? 0)),
  };
}
