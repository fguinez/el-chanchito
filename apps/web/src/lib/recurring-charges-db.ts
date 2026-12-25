// Database side of the recurring charges: the movements they are detected in,
// how far each product's data reaches, and the Presupuesto items they match.
// The rules live in lib/recurring-charges.

import { and, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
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
import { displayDescription, effectiveMerchantCategoryCode } from "@/lib/db/transactions";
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
  type Stretch,
} from "@/lib/recurring-charges";

/** Kinds that pay for things: accounts and cards, not loans or investments. */
const SPENDING_KINDS = PRODUCT_KINDS.filter(
  (kind) =>
    ["cash", "revolving_credit"].includes(KIND_INFO[kind].family) || kind === "debit_card"
);

const ENTERED_SOURCES = ["manual", "csv_import"];

/** Complete runs further apart than this may have left days unread: the email
 *  scrapers only search the last EMAIL_LOOKBACK_DAYS, 7 by default. */
const MAX_RUN_GAP_DAYS = 7;

/** Sorted run days joined into the stretches they read without a hole. */
function stretchesOf(days: readonly string[]): Stretch[] {
  const out: Stretch[] = [];
  for (const day of days) {
    const open = out.at(-1);
    if (open && day <= addDays(open.to, MAX_RUN_GAP_DAYS)) open.to = day;
    else out.push({ from: day, to: day });
  }
  return out;
}

const RUN_DAY = sql<string>`to_char(${scraperRuns.startedAt} AT TIME ZONE 'America/Santiago', 'YYYY-MM-DD')`;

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
  /** Charges left out because their product's data is months behind. */
  stale: number;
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
        mcc: effectiveMerchantCategoryCode,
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
      .selectDistinct({
        institution: scraperRuns.institution,
        day: RUN_DAY,
      })
      .from(scraperRuns)
      .where(
        and(
          eq(scraperRuns.status, "success"),
          sql`${RUN_DAY} BETWEEN ${addDays(today, -HISTORY_DAYS)} AND ${today}`
        )
      )
      .orderBy(RUN_DAY),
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
  const runDays = Map.groupBy(runs, (run) => run.institution);
  const scrapedStretches = new Map(
    [...runDays].map(([slug, days]) => [slug, stretchesOf(days.map((run) => run.day))])
  );
  // What a file covers, from its first row to its last. A row typed by hand
  // proves nothing about the others.
  const imported = Map.groupBy(
    rows.filter((row) => row.source === "csv_import").sort((a, b) => a.date.localeCompare(b.date)),
    (row) => row.productId
  );
  const coverage = new Map<string, Coverage>(
    productRows.map((product) => {
      const read = product.balanceAsOf ? santiagoDay(product.balanceAsOf) : today;
      const scraped = product.isActive
        ? (scrapedStretches.get(product.institutionSlug) ?? [])
            .filter(({ from }) => from <= read)
            .map(({ from, to }) => ({ from, to: to < read ? to : read }))
        : [];
      const file = imported.get(product.id);
      const entered = file ? [{ from: file[0].date, to: file.at(-1)!.date }] : [];
      return [product.id, { scraped, entered }];
    })
  );

  const productOf = new Map(productRows.map((product) => [product.id, product]));
  const detected = detectRecurringCharges(chargeRows, { today, coverage });
  const current = detected.filter((charge) => charge.status !== "stale");
  // A closed product will not be read again: nothing to warn about.
  const stale = detected.filter(
    (charge) => charge.status === "stale" && productOf.get(charge.productId)!.isActive
  ).length;
  const charges = current.map((charge) => {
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
    stale,
    charges: charges
      .map((charge) => ({ ...charge, budget: budget.get(charge.id) ?? null }))
      .sort((a, b) => (b.monthlyClp ?? 0) - (a.monthlyClp ?? 0)),
  };
}
