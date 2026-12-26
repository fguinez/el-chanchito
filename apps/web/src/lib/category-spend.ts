// Spending per category, the figure behind every category chart. Pure, so the
// rules are unit-tested apart from the database (GET /api/categories/spend
// loads and converts the rows).
//
// Semantics: internal transfers never count (see countsTowardFlow). A real
// category's spend is the negated net of its rows, so a refund subtracts from
// it, and a category that nets to zero or income drops out. "Sin categoría"
// counts only its expenses: income has no category to offset, so it must not
// shrink the uncategorized slice. Percents are shares of the scope's total.
//
// Flows: beside `amount`/`total` (the spend the donuts and stacked bars draw),
// every category, summary and group carries `expenses` and `income` (gross
// sums of its negative and positive rows, both positive) and `net` (expenses
// minus income: positive is net spending, negative net income). Category
// flows cover "Sin categoría" income too. Summary and group flows run over
// every counted row of the part, so a category that nets to income is missing
// from `categories` but still in its part's flows: a request scoped to one
// `categoryId` reads that category's flows there, whatever their sign.
// `netIncome` names those missing categories, and spendBreakdown is the one
// place that takes a chart's total back to its gross expenses.
// Product and institution groups with no spend are left out unless
// `keepIncomeGroups` is set (the route sets it for a `categoryId` or `rubro`
// scope), in which case a group with income alone stays.
//
// Subcategories (V046): a subcategory's rows count toward its parent, so the
// route rolls them up (rollUpToParents) before summarizing and every chart
// shows one slice per top-level category. A parent's detail panel asks for
// the split instead (categoryInfoFor with `splitParentId`): one slice per
// subcategory plus SPLIT_DIRECT_NAME for the rows assigned to the parent
// itself.
//
// Rubro dimension: key = MCC, parent = rubro group (rubroInfoFor), so
// rollUpToParents and the split apply unchanged; no code reads "Sin rubro".

import { DEFAULT_CATEGORY_COLOR } from "@/lib/categories";
import { merchantCategoryText } from "@/lib/merchant-category";
import { countsTowardFlow } from "@/lib/transactions";

/** The `categoryId` query value that selects uncategorized rows. */
export const UNCATEGORIZED_PARAM = "none";

/** A spend entry's key as a string, for chart keys and query values:
 *  UNCATEGORIZED_PARAM for the entry without one. */
export function spendKey(key: string | null): string {
  return key ?? UNCATEGORIZED_PARAM;
}

export const UNCATEGORIZED_NAME = "Sin categoría";
/** Gray of the uncategorized slice. */
export const UNCATEGORIZED_COLOR = "#cbd5e1";

/** What a spend entry's key is: a category id, or (rubro) a rubro group slug
 *  or merchant category code. */
export const SPEND_DIMENSIONS = ["category", "rubro"] as const;
export type SpendDimension = (typeof SPEND_DIMENSIONS)[number];

/** The rubro dimension's entry for the rows without an effective rubro. */
export const NO_RUBRO_NAME = "Sin rubro";

/** The names a dimension gives the entries its lookup does not name. */
export interface SpendLabels {
  /** The entry of the rows without a key. */
  unassigned: { name: string; color: string };
  /** A key missing from the lookup. */
  unknownName: string;
}

export const CATEGORY_SPEND_LABELS: SpendLabels = {
  unassigned: { name: UNCATEGORIZED_NAME, color: UNCATEGORIZED_COLOR },
  unknownName: "Categoría",
};

export const RUBRO_SPEND_LABELS: SpendLabels = {
  unassigned: { name: NO_RUBRO_NAME, color: UNCATEGORIZED_COLOR },
  unknownName: "Rubro",
};

export function spendLabelsFor(dimension: SpendDimension): SpendLabels {
  return dimension === "rubro" ? RUBRO_SPEND_LABELS : CATEGORY_SPEND_LABELS;
}

export const SPEND_GROUP_BYS = [
  "none",
  "month",
  "product",
  "institution",
  "category",
] as const;
export type SpendGroupBy = (typeof SPEND_GROUP_BYS)[number];

/** A signed amount already in the scope's currency, or a partial sum of rows
 *  that share every field (and the sign of their amounts). */
export interface SpendRow {
  /** The dimension's key (a category id, or a rubro group or code); null for
   *  the rows without one. */
  key: string | null;
  amount: number;
  /** YYYY-MM. */
  month: string;
  productId: string;
  institutionSlug: string;
  isInternalTransfer?: boolean;
  /** Converted from another currency into the scope's. */
  converted?: boolean;
}

export interface SpendCategoryInfo {
  id: string;
  name: string;
  color: string | null;
  /** The top-level category this one is a subcategory of (V046); for a
   *  merchant category code, its rubro group's slug. */
  parentId?: string | null;
}

/** A parent's split: the label of the rows assigned to the parent itself
 *  rather than to one of its subcategories. */
export const SPLIT_DIRECT_NAME = "Sin subcategoría";

/** `rows` with every subcategory's rows moved onto its parent, so each
 *  top-level category sums its subcategories too. Ids missing from
 *  `categoryInfo` stay as they are. */
export function rollUpToParents(
  rows: readonly SpendRow[],
  categoryInfo: ReadonlyMap<string, SpendCategoryInfo>
): SpendRow[] {
  return rows.map((row) => {
    const parentId = row.key ? categoryInfo.get(row.key)?.parentId : null;
    return parentId ? { ...row, key: parentId } : row;
  });
}

/** `hex` (#rrggbb) mixed toward white by `amount` (0 to 1). */
export function lightenColor(hex: string, amount: number): string {
  const channel = (i: number) => {
    const value = parseInt(hex.slice(i, i + 2), 16);
    return Math.round(value + (255 - value) * amount)
      .toString(16)
      .padStart(2, "0");
  };
  return `#${channel(1)}${channel(3)}${channel(5)}`;
}

/**
 * The category lookup the summaries read, from the categories table's rows.
 * A subcategory without a color of its own takes its parent's. With
 * `splitParentId` (a parent's breakdown), that parent is renamed
 * SPLIT_DIRECT_NAME, since only its direct rows keep its id, and its
 * colorless subcategories get lighter shades of its color so the slices stay
 * apart.
 */
export function categoryInfoFor(
  rows: readonly SpendCategoryInfo[],
  { splitParentId }: { splitParentId?: string } = {}
): Map<string, SpendCategoryInfo> {
  const byId = new Map(rows.map((c) => [c.id, c]));
  const info = new Map<string, SpendCategoryInfo>();
  let shade = 0;
  for (const c of [...rows].sort((a, b) => a.name.localeCompare(b.name, "es"))) {
    const parent = c.parentId ? byId.get(c.parentId) : undefined;
    let color = c.color ?? parent?.color ?? null;
    if (splitParentId && c.parentId === splitParentId && c.color == null) {
      const base = parent?.color ?? DEFAULT_CATEGORY_COLOR;
      color = lightenColor(base, 0.2 + 0.15 * (shade++ % 4));
    }
    info.set(c.id, {
      ...c,
      name: c.id === splitParentId ? SPLIT_DIRECT_NAME : c.name,
      color,
    });
  }
  return info;
}

/** A merchant category code seen in the spend rows, with what the database
 *  says of it (merchant_category_label() and merchant_category_group()). */
export interface SpendRubroCode {
  code: string;
  label: string | null;
  groupSlug: string | null;
}

/** How far a split code's color moves from its group's toward white, 0.15
 *  to 0.65: a function of the code alone, so a code keeps its shade across
 *  periods. Golden-ratio steps keep nearby codes apart. */
export function rubroShade(code: string): number {
  const step = (Number(code) * 0.6180339887) % 1;
  return 0.15 + 0.5 * step;
}

/** The rubro lookup: groups under their slug, codes as children of their
 *  group so rollUpToParents sums them up. Codes sharing a label (network
 *  ranges) read merchantCategoryText's longer form to stay apart. */
export function rubroInfoFor(
  groups: readonly { slug: string; name: string; color: string }[],
  codes: readonly SpendRubroCode[],
  { split = false }: { split?: boolean } = {}
): Map<string, SpendCategoryInfo> {
  const info = new Map<string, SpendCategoryInfo>();
  for (const g of groups) {
    info.set(g.slug, { id: g.slug, name: g.name, color: g.color, parentId: null });
  }
  const labelCount = new Map<string, number>();
  for (const c of codes) {
    if (c.label) labelCount.set(c.label, (labelCount.get(c.label) ?? 0) + 1);
  }
  const named = codes.map((c) => ({
    ...c,
    name:
      c.label && labelCount.get(c.label) === 1
        ? c.label
        : merchantCategoryText(c.code, c.label),
  }));
  for (const c of named) {
    const groupColor = c.groupSlug ? (info.get(c.groupSlug)?.color ?? null) : null;
    let color = groupColor;
    if (split && c.groupSlug) {
      color = lightenColor(groupColor ?? DEFAULT_CATEGORY_COLOR, rubroShade(c.code));
    }
    info.set(c.code, { id: c.code, name: c.name, color, parentId: c.groupSlug });
  }
  return info;
}

/** How much of the expense amount the rubro dimension covers. */
export interface RubroCoverage {
  /** Gross expenses of the counted rows, positive, in the scope's currency. */
  expenses: number;
  /** The part of `expenses` whose rows have an effective rubro. */
  withRubro: number;
  /** withRubro over expenses, 0 to 100; null without expenses. */
  percent: number | null;
}

function coverageOf(expenses: number, withRubro: number): RubroCoverage {
  return {
    expenses,
    withRubro,
    percent: expenses > 0 ? (withRubro / expenses) * 100 : null,
  };
}

/** Coverage of `rows` keyed by rubro (a null key has none). */
export function rubroCoverage(rows: readonly SpendRow[]): RubroCoverage {
  let expenses = 0;
  let withRubro = 0;
  for (const row of rows) {
    if (!countsTowardFlow(row) || !(row.amount < 0)) continue;
    expenses -= row.amount;
    if (row.key != null) withRubro -= row.amount;
  }
  return coverageOf(expenses, withRubro);
}

/** Coverage of some groups of a rubro response, such as the months shown out
 *  of a longer window. */
export function rubroCoverageOfGroups(
  groups: readonly CategorySpendGroup[]
): RubroCoverage {
  let expenses = 0;
  let without = 0;
  for (const group of groups) {
    expenses += group.expenses;
    without += group.categories.find((c) => c.key === null)?.expenses ?? 0;
  }
  return coverageOf(expenses, expenses - without);
}

/** Gross flows of a set of counted rows, in the scope's currency. */
export interface SpendFlows {
  /** Sum of the negative rows, as a positive number. */
  expenses: number;
  /** Sum of the positive rows. */
  income: number;
  /** expenses - income: positive is net spending, negative net income. */
  net: number;
}

/** One entry's flows, by category or rubro. */
export interface SpendEntry extends SpendFlows {
  /** The dimension's key: a category id, or a rubro group slug or code; null
   *  for "Sin categoría" ("Sin rubro"). */
  key: string | null;
  name: string;
  color: string;
}

export interface CategorySpend extends SpendEntry {
  /** Positive spend in the scope's currency. */
  amount: number;
  /** Share of the scope's total, 0 to 100. */
  percent: number;
}

export interface CategorySpendSummary extends SpendFlows {
  /** Sum of `categories`' amounts: spend only (see the header). */
  total: number;
  /** Largest first; "Sin categoría" always last. */
  categories: CategorySpend[];
  /** The entries missing from `categories` because their income covers their
   *  expenses, by name; never "Sin categoría". Absent when there are none. */
  netIncome?: SpendEntry[];
  /** The part of `expenses` converted from other currencies; absent when none. */
  convertedExpenses?: number;
}

export interface CategorySpendGroup extends CategorySpendSummary {
  /** YYYY-MM, product id, institution slug, or the dimension's key (see
   *  spendKey: UNCATEGORIZED_PARAM for "Sin categoría" or "Sin rubro"). */
  key: string;
}

/** GET /api/categories/spend. */
export interface CategorySpendResponse extends CategorySpendSummary {
  /** The query's bounds: an inclusive transaction_date window (null = open
   *  side) and the budget month (YYYY-MM-01), as given. */
  from: string | null;
  to: string | null;
  month: string | null;
  /** The product's own currency for a product scope, else CLP. */
  currency: string;
  dimension: SpendDimension;
  groupBy: SpendGroupBy;
  /** Present unless `groupBy` is "none"; `label` is the YYYY-MM month, the
   *  product's display name, the institution's name or the name of the
   *  dimension's entry (with its color, for "category" groups: by category,
   *  or by rubro group or code with the rubro dimension). */
  groups?: (CategorySpendGroup & { label: string; color?: string })[];
  /** Whether any expense has a rubro, so the rubro dimension has something to
   *  show. */
  hasRubro: boolean;
  /** Only with the rubro dimension. */
  coverage?: RubroCoverage;
  /** Expense rows (amount < 0) left out because their currency has no CLP
   *  rate; unconvertible income never counts as spend, so it is not here. */
  unconvertedCount: number;
  /** Income rows (amount > 0) left out of every flow for the same reason. */
  unconvertedIncomeCount: number;
}

function flowsOf(expenses: number, income: number): SpendFlows {
  return { expenses, income, net: expenses - income };
}

/** Spend per category (or the dimension's key) over `rows`, ranked, with
 *  shares of the total. `labels` names the entries the lookup does not. */
export function summarizeSpend(
  rows: readonly SpendRow[],
  categoryInfo: ReadonlyMap<string, SpendCategoryInfo>,
  labels: SpendLabels = CATEGORY_SPEND_LABELS
): CategorySpendSummary {
  // Gross expenses and income per category id ("" = uncategorized).
  const gross = new Map<string, { expenses: number; income: number }>();
  let expenses = 0;
  let income = 0;
  let convertedExpenses = 0;
  for (const row of rows) {
    if (!countsTowardFlow(row)) continue;
    const key = row.key ?? "";
    const entry = gross.get(key) ?? { expenses: 0, income: 0 };
    if (row.amount < 0) {
      entry.expenses -= row.amount;
      expenses -= row.amount;
      if (row.converted) convertedExpenses -= row.amount;
    } else {
      entry.income += row.amount;
      income += row.amount;
    }
    gross.set(key, entry);
  }

  const ranked: Omit<CategorySpend, "percent">[] = [];
  const netIncome: SpendEntry[] = [];
  let uncategorized: Omit<CategorySpend, "percent"> | null = null;
  for (const [key, entry] of gross) {
    const flows = flowsOf(entry.expenses, entry.income);
    if (key === "") {
      if (entry.expenses > 0) {
        uncategorized = {
          key: null,
          name: labels.unassigned.name,
          color: labels.unassigned.color,
          amount: entry.expenses,
          ...flows,
        };
      }
      continue;
    }
    const info = categoryInfo.get(key);
    const named = {
      key,
      name: info?.name ?? labels.unknownName,
      color: info?.color ?? DEFAULT_CATEGORY_COLOR,
      ...flows,
    };
    if (flows.net > 0) ranked.push({ ...named, amount: flows.net });
    else netIncome.push(named);
  }
  netIncome.sort((a, b) => a.name.localeCompare(b.name, "es"));
  ranked.sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name, "es"));
  if (uncategorized) ranked.push(uncategorized);

  const total = ranked.reduce((sum, c) => sum + c.amount, 0);
  return {
    total,
    ...flowsOf(expenses, income),
    categories: ranked.map((c) => ({
      ...c,
      percent: total > 0 ? (c.amount / total) * 100 : 0,
    })),
    ...(netIncome.length > 0 && { netIncome }),
    ...(convertedExpenses > 0 && { convertedExpenses }),
  };
}

/** At or below this, a difference between two sums is float noise. */
export const SPEND_NOISE = 1e-6;

/** Whether a summary's total has refunds taken off its gross expenses. */
export function isNetOfRefunds({
  expenses,
  total,
}: Pick<CategorySpendSummary, "expenses" | "total">): boolean {
  return expenses - total > SPEND_NOISE;
}

/** In place of "Sin gastos" when there were expenses and refunds cover them. */
export const REFUNDED_MESSAGE = "Las devoluciones cubren todos los gastos de este período.";

/** One entry of a breakdown: expenses - refunds = total. */
export interface SpendBreakdownEntry {
  key: string | null;
  name: string;
  color: string;
  expenses: number;
  refunds: number;
  total: number;
}

export interface SpendBreakdown {
  /** Gross expenses. */
  expenses: number;
  /** Income taken off those expenses, never more than its own entry (and
   *  part) spent. */
  refunds: number;
  /** What the chart or table totals: expenses - refunds. */
  total: number;
  /** Largest total first; "Sin categoría" always last. */
  entries: SpendBreakdownEntry[];
  /** Income beyond its own part's expenses, of entries that spend in another
   *  part: a refund in a later month than its purchase. Not in `refunds`. */
  carried: number;
  /** Income of the rows without a key, which no total subtracts. */
  unassignedIncome: number;
  /** The part of `expenses` converted from other currencies. */
  convertedExpenses: number;
}

/**
 * Why a total is lower than its gross expenses, over the summaries it adds up:
 * one for a donut, one per month for the bars and the month table. Each entry
 * is netted within its own part, as summarizeSpend does.
 */
export function spendBreakdown(
  parts: readonly CategorySpendSummary[]
): SpendBreakdown {
  const entries = new Map<string, SpendBreakdownEntry & { surplus: number }>();
  let unassignedIncome = 0;
  let convertedExpenses = 0;
  const add = (entry: SpendEntry, total: number, surplus: number) => {
    const key = spendKey(entry.key);
    const { name, color } = entry;
    const seen = entries.get(key) ?? {
      key: entry.key,
      name,
      color,
      expenses: 0,
      refunds: 0,
      total: 0,
      surplus: 0,
    };
    seen.expenses += entry.expenses;
    seen.refunds += entry.expenses - total;
    seen.total += total;
    seen.surplus += surplus;
    entries.set(key, seen);
  };
  for (const part of parts) {
    convertedExpenses += part.convertedExpenses ?? 0;
    let keyedIncome = 0;
    for (const c of part.categories) {
      add(c, c.amount, 0);
      if (c.key !== null) keyedIncome += c.income;
    }
    for (const entry of part.netIncome ?? []) {
      add(entry, 0, -entry.net);
      keyedIncome += entry.income;
    }
    unassignedIncome += part.income - keyedIncome;
  }
  const all = [...entries.values()];
  const sum = (field: "expenses" | "refunds" | "total") =>
    all.reduce((s, e) => s + e[field], 0);
  return {
    expenses: sum("expenses"),
    refunds: sum("refunds"),
    total: sum("total"),
    entries: all
      .filter((e) => e.expenses > 0)
      .map(({ key, name, color, expenses, refunds, total }) => ({
        key,
        name,
        color,
        expenses,
        refunds,
        total,
      }))
      .sort(
        (a, b) =>
          Number(a.key === null) - Number(b.key === null) ||
          b.total - a.total ||
          a.name.localeCompare(b.name, "es")
      ),
    carried: all.reduce((s, e) => s + (e.total > 0 ? e.surplus : 0), 0),
    unassignedIncome,
    convertedExpenses,
  };
}

function groupKey(row: SpendRow, groupBy: Exclude<SpendGroupBy, "none">): string {
  if (groupBy === "month") return row.month;
  if (groupBy === "product") return row.productId;
  if (groupBy === "category") return spendKey(row.key);
  return row.institutionSlug;
}

/** Every YYYY-MM from `from`'s month to `to`'s, both YYYY-MM-DD. */
export function monthsBetween(from: string, to: string): string[] {
  const months: string[] = [];
  let [year, month] = from.slice(0, 7).split("-").map(Number);
  const last = to.slice(0, 7);
  for (;;) {
    const key = `${year}-${String(month).padStart(2, "0")}`;
    if (key > last) break;
    months.push(key);
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return months;
}

/**
 * `rows` split by month, product, institution or "category" (the dimension's
 * key), each part summarized on its own (shares are of the part's total). Month groups run oldest first and
 * cover every month of `window` when given, empty ones included, so a bar
 * chart keeps its gaps; product, institution and category groups run largest
 * first and leave out those with no spend, unless `keepIncomeGroups` keeps those with
 * income (ranked after the spenders, by income). `labels` as summarizeSpend.
 */
export function groupSpend(
  rows: readonly SpendRow[],
  categoryInfo: ReadonlyMap<string, SpendCategoryInfo>,
  groupBy: Exclude<SpendGroupBy, "none">,
  window?: { from: string; to: string },
  {
    keepIncomeGroups = false,
    labels = CATEGORY_SPEND_LABELS,
  }: { keepIncomeGroups?: boolean; labels?: SpendLabels } = {}
): CategorySpendGroup[] {
  const parts = new Map<string, SpendRow[]>();
  if (groupBy === "month" && window) {
    for (const month of monthsBetween(window.from, window.to)) parts.set(month, []);
  }
  for (const row of rows) {
    const key = groupKey(row, groupBy);
    const part = parts.get(key);
    if (part) part.push(row);
    else parts.set(key, [row]);
  }

  const groups = [...parts].map(([key, part]) => ({
    key,
    ...summarizeSpend(part, categoryInfo, labels),
  }));
  if (groupBy === "month") return groups.sort((a, b) => a.key.localeCompare(b.key));
  return groups
    .filter((g) => g.total > 0 || (keepIncomeGroups && g.income > 0))
    .sort(
      (a, b) =>
        b.total - a.total || b.income - a.income || a.key.localeCompare(b.key)
    );
}

/** The first and last YYYY-MM-DD of a YYYY-MM month. */
export function monthWindow(month: string): { from: string; to: string } {
  const [year, m] = month.split("-").map(Number);
  const lastDay = new Date(Date.UTC(year, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(lastDay).padStart(2, "0")}` };
}

/** A Gastos link's day window, optionally within one product or institution
 *  and with a description search. */
interface ExpensesScope {
  from: string;
  to: string;
  productId?: string;
  institution?: string;
  q?: string;
  /** Also filters by an entry of the other dimension. */
  within?: { dimension: SpendDimension; key: string | null };
}

/** The Gastos page filtered to one entry of a spend chart, by its `key` (null =
 *  "Sin categoría" or "Sin rubro"), over a scope, and charting the same
 *  dimension (see lib/expenses-filters for how the page reads it). */
export function spendExpensesHref(
  dimension: SpendDimension,
  key: string | null,
  { from, to, productId, institution, q, within }: ExpensesScope
): string {
  const params = new URLSearchParams({ [dimension]: spendKey(key), from, to });
  if (within) params.set(within.dimension, spendKey(within.key));
  if (dimension === "rubro") params.set("by", dimension);
  if (productId) params.set("product", productId);
  if (institution) params.set("institution", institution);
  if (q?.trim()) params.set("q", q.trim());
  return `/expenses?${params}`;
}

/** Query param holding the category open in the Categorías detail panel: a
 *  category id, or UNCATEGORIZED_PARAM for "Sin categoría". */
export const CATEGORY_PARAM = "category";

/** The detail panel's period: a preset id or `YYYY-MM..YYYY-MM`. */
export const PERIOD_PARAM = "period";

/** The Categorías page with one category's detail panel open, optionally
 *  over a given period. */
export function categoryDetailHref(categoryId: string | null, period?: string): string {
  const params = new URLSearchParams({
    [CATEGORY_PARAM]: categoryId ?? UNCATEGORIZED_PARAM,
  });
  if (period) params.set(PERIOD_PARAM, period);
  return `/categories?${params}`;
}

/** Query param holding the rubro open in the Rubros detail panel: a group
 *  slug, a merchant category code, or UNCATEGORIZED_PARAM for "Sin rubro". */
export const RUBRO_PARAM = "rubro";

/** The Gastos > Rubros page with one rubro's detail panel open, optionally
 *  over a given period. */
export function rubroDetailHref(rubro: string | null, period?: string): string {
  const params = new URLSearchParams({ [RUBRO_PARAM]: spendKey(rubro) });
  if (period) params.set(PERIOD_PARAM, period);
  return `/expenses/rubros?${params}`;
}
