import { NextRequest, NextResponse } from "next/server";
import { and, eq, gte, isNull, lte, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  accounts,
  categories,
  institutions,
  merchantCategoryGroups,
  products,
  transactions,
} from "@/lib/db/schema";
import {
  effectiveMerchantCategoryCode,
  inCategoryScope,
  notDeleted,
} from "@/lib/db/transactions";
import { failureBody, parseSearchParams } from "@/lib/api/validation";
import { categorySpendQuerySchema } from "@/lib/api/schemas";
import {
  categoryInfoFor,
  groupSpend,
  rollUpToParents,
  rubroCoverage,
  rubroInfoFor,
  spendLabelsFor,
  summarizeSpend,
  UNCATEGORIZED_PARAM,
  type CategorySpendResponse,
  type SpendCategoryInfo,
  type SpendRow,
  type SpendRubroCode,
} from "@/lib/category-spend";
import { getRateBook } from "@/lib/rate-book";
import { DEFAULT_CATEGORY_COLOR } from "@/lib/categories";
import { ratesFor, toClp } from "@/lib/rates";
import { displayProductName } from "@/lib/product-names";

const txnMonth = sql<string>`to_char(${transactions.transactionDate}, 'YYYY-MM')`;
const rubroGroup = sql<string | null>`merchant_category_group(${effectiveMerchantCategoryCode})`;
const rubroLabel = sql<string | null>`merchant_category_label(${effectiveMerchantCategoryCode})`;

/**
 * GET /api/categories/spend?from=&to=: spending per category over an
 * inclusive transaction_date window, a budget `month` (scheduled_month), or
 * both (see lib/category-spend for what counts), with each
 * category's id, name, color, amount and percent, ranked. Optional filters:
 * `productId` (amounts then stay in the product's currency), `institution`
 * (slug), `categoryId` (a uuid, or `none` for uncategorized rows); outside a
 * product, amounts are CLP converted with each product's rates. `groupBy`
 * month|product|institution|category adds `groups`, each summarized on its
 * own (category groups carry the category's color too).
 * Subcategories (V046) roll into their parent: one entry per top-level
 * category, and a parent's `categoryId` takes in its subcategories' rows.
 * `split=1` keeps them apart instead; scoped to a parent, the parent's own
 * rows then read "Sin subcategoría". Scoped to a subcategory, only its rows
 * count, under its own name.
 * Beside the spend, every category, group and the whole scope carry their
 * gross `expenses`, `income` and `net`; with a `categoryId`, product and
 * institution groups with income alone are listed too.
 * `dimension=rubro` (default `category`) keys the entries by rubro instead:
 * the effective merchant category code of each row, rolled into its rubro
 * group (one entry per group; `split=1` one per code), with "Sin rubro" for
 * the rows without a code (not the "Otros" group) and the response's
 * `coverage`: how much of the expense amount has a rubro. Every filter,
 * `categoryId` included, still applies, and `groupBy=category` groups by the
 * dimension (rubro group or code).
 * 400 for a bad query, 404 for an unknown product or institution.
 */
export async function GET(request: NextRequest) {
  const query = parseSearchParams(
    request.nextUrl.searchParams,
    categorySpendQuerySchema
  );
  if (!query.ok) return query.response;
  const { productId, institution, categoryId, dimension, groupBy, split } =
    query.data;
  const rubro = dimension === "rubro";
  const labels = spendLabelsFor(dimension);
  const from = query.data.from ?? null;
  const to = query.data.to ?? null;
  const month = query.data.month ?? null;

  try {
    let currency = "CLP";
    if (productId) {
      const [product] = await db
        .select({ currency: products.currency })
        .from(products)
        .where(eq(products.id, productId))
        .limit(1);
      if (!product) {
        return NextResponse.json(
          failureBody({ error: "Product not found", field: "productId" }),
          { status: 404 }
        );
      }
      currency = product.currency;
    }
    if (institution) {
      const [known] = await db
        .select({ id: institutions.id })
        .from(institutions)
        .where(eq(institutions.slug, institution))
        .limit(1);
      if (!known) {
        return NextResponse.json(
          failureBody({ error: "Institution not found", field: "institution" }),
          { status: 404 }
        );
      }
    }

    // Soft-deleted rows (V033) and internal transfers never count as spend.
    const conditions: SQL[] = [
      notDeleted,
      eq(transactions.isInternalTransfer, false),
    ];
    if (from) conditions.push(gte(transactions.transactionDate, from));
    if (to) conditions.push(lte(transactions.transactionDate, to));
    if (month) conditions.push(eq(transactions.scheduledMonth, month));
    if (productId) conditions.push(eq(transactions.productId, productId));
    if (institution) conditions.push(eq(institutions.slug, institution));
    if (categoryId === UNCATEGORIZED_PARAM) {
      conditions.push(isNull(transactions.categoryId));
    } else if (categoryId) {
      conditions.push(inCategoryScope(categoryId));
    }

    // Partial sums per key (category or code), product and month, split by
    // sign so the expenses without a key stay apart from the income without
    // one. A code's group and label are functions of it, so grouping by them
    // too keeps the same parts.
    const key = rubro ? effectiveMerchantCategoryCode : transactions.categoryId;
    const [sums, cats, rubroGroups, book] = await Promise.all([
      db
        .select({
          key,
          rubroGroup: rubro ? rubroGroup : sql<string | null>`NULL::text`,
          rubroLabel: rubro ? rubroLabel : sql<string | null>`NULL::text`,
          productId: products.id,
          productName: products.name,
          productKind: products.kind,
          currency: products.currency,
          institutionSlug: institutions.slug,
          institutionName: institutions.name,
          month: txnMonth,
          // Raw SUM/COUNT bypass the column's number mapping.
          amount: sql<string>`sum(${transactions.amount})`,
          rows: sql<string>`count(*)`,
        })
        .from(transactions)
        .innerJoin(products, eq(transactions.productId, products.id))
        .innerJoin(accounts, eq(products.accountId, accounts.id))
        .innerJoin(institutions, eq(accounts.institutionId, institutions.id))
        .where(and(...conditions))
        .groupBy(
          key,
          ...(rubro ? [rubroGroup, rubroLabel] : []),
          products.id,
          institutions.id,
          txnMonth,
          sql`${transactions.amount} < 0`
        ),
      rubro
        ? null
        : db
            .select({
              id: categories.id,
              name: categories.name,
              color: categories.color,
              parentId: categories.parentId,
            })
            .from(categories),
      rubro
        ? db
            .select({
              slug: merchantCategoryGroups.slug,
              name: merchantCategoryGroups.name,
              color: merchantCategoryGroups.color,
            })
            .from(merchantCategoryGroups)
        : null,
      productId ? null : getRateBook(),
    ]);

    let rollUp: boolean;
    let categoryInfo: Map<string, SpendCategoryInfo>;
    if (rubroGroups) {
      const codes = new Map<string, SpendRubroCode>();
      for (const sum of sums) {
        if (sum.key != null && !codes.has(sum.key)) {
          codes.set(sum.key, {
            code: sum.key,
            label: sum.rubroLabel,
            groupSlug: sum.rubroGroup,
          });
        }
      }
      rollUp = !split;
      categoryInfo = rubroInfoFor(rubroGroups, [...codes.values()], { split });
    } else {
      const scoped = categoryId && categoryId !== UNCATEGORIZED_PARAM
        ? cats?.find((c) => c.id === categoryId)
        : undefined;
      // A subcategory's own scope keeps its name; rolling it up would show the
      // parent's.
      rollUp = !split && !scoped?.parentId;
      categoryInfo = categoryInfoFor(cats ?? [], {
        splitParentId: split && scoped && !scoped.parentId ? scoped.id : undefined,
      });
    }

    const converted: SpendRow[] = [];
    let unconvertedCount = 0;
    let unconvertedIncomeCount = 0;
    for (const sum of sums) {
      const native = Number(sum.amount);
      const amount = book
        ? toClp(
            sum.currency,
            native,
            ratesFor(book, {
              productId: sum.productId,
              institutionSlug: sum.institutionSlug,
            })
          )
        : native;
      if (amount == null) {
        // Sums split by sign, so a negative one holds only expense rows.
        if (native < 0) unconvertedCount += Number(sum.rows);
        else if (native > 0) unconvertedIncomeCount += Number(sum.rows);
        continue;
      }
      converted.push({
        key: sum.key,
        amount,
        month: sum.month,
        productId: sum.productId,
        institutionSlug: sum.institutionSlug,
      });
    }

    const rows = rollUp ? rollUpToParents(converted, categoryInfo) : converted;
    const body: CategorySpendResponse = {
      from,
      to,
      month,
      currency,
      dimension,
      groupBy,
      ...summarizeSpend(rows, categoryInfo, labels),
      unconvertedCount,
      unconvertedIncomeCount,
    };
    if (rubro) body.coverage = rubroCoverage(converted);
    if (groupBy !== "none") {
      const groupLabels = new Map<string, string>();
      for (const sum of sums) {
        if (groupBy === "product") {
          groupLabels.set(
            sum.productId,
            displayProductName(
              {
                name: sum.productName,
                kind: sum.productKind,
                currency: sum.currency,
              },
              sum.institutionName
            )
          );
        } else if (groupBy === "institution") {
          groupLabels.set(sum.institutionSlug, sum.institutionName);
        }
      }
      body.groups = groupSpend(
        rows,
        categoryInfo,
        groupBy,
        // Empty months are filled in only over a closed window.
        from && to ? { from, to } : undefined,
        // One category's panel shows where its income lands too; the rubro
        // lens is expenses only, so it never lists income-only groups.
        { keepIncomeGroups: categoryId != null && !rubro, labels }
      ).map((group) => {
        if (groupBy !== "category") {
          return { ...group, label: groupLabels.get(group.key) ?? group.key };
        }
        const info = categoryInfo.get(group.key);
        return {
          ...group,
          label: info?.name ?? labels.unassigned.name,
          color: info ? (info.color ?? DEFAULT_CATEGORY_COLOR) : labels.unassigned.color,
        };
      });
    }
    return NextResponse.json(body);
  } catch (error) {
    console.error("GET /api/categories/spend failed:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
