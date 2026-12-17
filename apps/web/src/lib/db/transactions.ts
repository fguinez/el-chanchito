import { and, desc, isNull, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { searchTokens } from "@/lib/transaction-search";
import { categories, transactions } from "./schema";

/** A visible (not soft-deleted, V033) transaction. Centralizes the
 *  deleted_at IS NULL filter that every dashboard read applies. */
export const notDeleted = isNull(transactions.deletedAt);

/** The rows a `categoryId` filter keeps (V046): those assigned to the
 *  category or to one of its subcategories. A subcategory has none of its
 *  own, so filtering on one keeps only its rows. */
export function inCategoryScope(categoryId: string): SQL {
  return sql`${transactions.categoryId} IN (SELECT ${categories.id} FROM ${categories} WHERE ${categories.id} = ${categoryId} OR ${categories.parentId} = ${categoryId})`;
}

/** A transaction's effective rubro: the merchant category code (MCC, V055)
 *  the spend's rubro dimension groups by. Today the scraped code alone; #204
 *  makes it COALESCE(merchant_category_code, assigned_merchant_category_code)
 *  so an automation can give a rubro to rows the scraper left without one. */
export const effectiveMerchantCategoryCode = sql<string | null>`${transactions.merchantCategoryCode}`;

/** How many of a product's newest movements its page lists. A credit card's
 *  billing cycle reads the statement dates of these same rows, so whatever
 *  shows one movement's billing status loads them too (lib/card-billing). */
export const PRODUCT_TRANSACTIONS_LIMIT = 500;

/** A product's movements newest first: createdAt breaks same-day ties, and the
 *  id breaks the ties left (rows inserted in one statement share createdAt),
 *  so the order, and so which rows PRODUCT_TRANSACTIONS_LIMIT keeps, is the
 *  same on every load and in every route that reads it. */
export const newestTransactionsFirst = [
  desc(transactions.transactionDate),
  desc(transactions.createdAt),
  desc(transactions.id),
];

/** displayDescription over a given transactions table, possibly an `alias()`
 *  (a query that joins transactions twice, like a transfer's two legs, needs
 *  one per leg). */
export function displayDescriptionOf(txn: {
  customDescription: AnyPgColumn;
  autoDescription: AnyPgColumn;
  description: AnyPgColumn;
}): SQL<string> {
  return sql<string>`COALESCE(${txn.customDescription}, ${txn.autoDescription}, ${txn.description})`;
}

/** The description to SHOW for a transaction: the one-time custom override
 *  (V034), else the description an automation set (V052, materialized on the
 *  row), else the scraped/manual description. Use this only for DISPLAY, never
 *  for matching (automations key on the raw scraped `description`). */
export const displayDescription = displayDescriptionOf(transactions);

/** `text` folded the way normalizeSearchText (lib/transaction-search) folds a
 *  query: NFD, combining accents (U+0300 to U+036F) stripped, lowercased.
 *  Built-ins only (no `unaccent`, as V014), so it runs on the stock
 *  postgres:16-alpine image; `lower()` alone would keep the accents. */
export function foldForSearch(text: SQL | AnyPgColumn): SQL<string> {
  // The SQL text reads '[\u0300-\u036f]': a Postgres regex escape (the
  // backslash is doubled for the template literal), not a JS one.
  return sql<string>`lower(regexp_replace(normalize(${text}, NFD), '[\\u0300-\\u036f]', '', 'g'))`;
}

/** The rows a search box query keeps (see lib/transaction-search): every word
 *  of `query` must appear in one of `fields`, folded, as a literal substring
 *  (`strpos`, so `%` and `_` are plain characters). Undefined for a blank
 *  query, so `and()` drops it. `fields` default to the raw and the display
 *  description of `transactions`; pass
 *  `[txn.description, displayDescriptionOf(txn)]` for an alias. */
export function descriptionMatches(
  query: string | null | undefined,
  fields: readonly (SQL | AnyPgColumn)[] = [
    transactions.description,
    displayDescription,
  ]
): SQL | undefined {
  const tokens = searchTokens(query);
  if (tokens.length === 0 || fields.length === 0) return undefined;
  const folded = fields.map(foldForSearch);
  return and(
    ...tokens.map((token) =>
      or(...folded.map((text) => sql`strpos(${text}, ${token}) > 0`))
    )
  );
}
