// The Gastos page's URL filters (?category=&rubro=&from=&to=&product=&institution=&q=)
// and its chart's dimension (?by=rubro), read leniently: a malformed value is ignored rather than sent to the API,
// which would 400 on it. Charts link here with spendExpensesHref.

import { UNCATEGORIZED_PARAM } from "@/lib/category-spend";
import { RUBRO_VALUE_PATTERN, splitRubroParam } from "@/lib/rubro-filter";
import { SEARCH_QUERY_MAX_LENGTH } from "@/lib/transaction-search";

export interface ExpensesFilters {
  /** A category uuid, or UNCATEGORIZED_PARAM for "Sin categoría". */
  category?: string;
  /** Rubro groups, codes or NO_RUBRO_PARAM (see lib/rubro-filter); never
   *  empty. */
  rubro?: string[];
  /** Inclusive transaction_date bounds, YYYY-MM-DD. */
  from?: string;
  to?: string;
  /** A product id. */
  product?: string;
  /** An institution slug. */
  institution?: string;
  /** A description search, trimmed (see lib/transaction-search). */
  q?: string;
  /** What the chart shows instead of categories; it filters nothing. */
  by?: "rubro";
}

export const EXPENSES_FILTER_KEYS = [
  "category",
  "rubro",
  "from",
  "to",
  "product",
  "institution",
  "q",
] as const satisfies readonly (keyof ExpensesFilters)[];

const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG = /^[a-z0-9][a-z0-9_-]*$/i;

export function parseExpensesFilters(params: URLSearchParams): ExpensesFilters {
  const filters: ExpensesFilters = {};
  const category = params.get("category");
  if (category === UNCATEGORIZED_PARAM || (category && UUID.test(category))) {
    filters.category = category.toLowerCase();
  }
  const rubro = splitRubroParam(params.get("rubro") ?? "").filter((v) =>
    RUBRO_VALUE_PATTERN.test(v)
  );
  if (rubro.length > 0) filters.rubro = rubro;
  const from = params.get("from");
  if (from && DAY.test(from)) filters.from = from;
  const to = params.get("to");
  // A window that runs backwards keeps only its start.
  if (to && DAY.test(to) && !(filters.from && to < filters.from)) filters.to = to;
  const product = params.get("product");
  if (product && UUID.test(product)) filters.product = product.toLowerCase();
  const institution = params.get("institution");
  // Slugs are lowercase; the API matches them exactly.
  if (institution && SLUG.test(institution)) {
    filters.institution = institution.toLowerCase();
  }
  // Cut to what the API accepts, so a long hand-typed URL still searches.
  const q = params.get("q")?.trim().slice(0, SEARCH_QUERY_MAX_LENGTH).trim();
  if (q) filters.q = q;
  if (params.get("by") === "rubro") filters.by = "rubro";
  return filters;
}
