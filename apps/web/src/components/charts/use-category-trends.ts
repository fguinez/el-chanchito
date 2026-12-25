"use client";

import { useMemo, useState } from "react";
import { useCategorySpend } from "@/components/charts/use-category-spend";
import {
  categoryTrends,
  monthOf,
  trailingMonthsWindow,
  type CategoryTrend,
} from "@/lib/category-trends";

/**
 * Every category's trend over the `months` months ending with the current
 * one, CLP and every product, from one GET /api/categories/spend?groupBy=month
 * (see lib/category-trends). `trends` is null while loading or on error.
 * Subcategories roll into their parent unless `split` keeps every category
 * apart (the Categorías table's subcategory rows read that one).
 */
export function useCategoryTrends(
  months: number,
  refreshKey = 0,
  { split = false }: { split?: boolean } = {}
): {
  trends: Map<string, CategoryTrend> | null;
  currentMonth: string;
  error: boolean;
  refreshing: boolean;
  retry: () => void;
} {
  // Fixed at mount, so a page left open past midnight keeps one window.
  const [currentMonth] = useState(() => monthOf(new Date()));
  const { from, to } = trailingMonthsWindow(currentMonth, months);
  const params = new URLSearchParams({ from, to, groupBy: "month" });
  if (split) params.set("split", "1");
  const query = params.toString();
  const { data, error, refreshing, retry } = useCategorySpend(query, refreshKey);
  const trends = useMemo(
    () => (data ? categoryTrends(data.groups ?? [], currentMonth, months) : null),
    [data, currentMonth, months]
  );
  return { trends, currentMonth, error, refreshing, retry };
}
