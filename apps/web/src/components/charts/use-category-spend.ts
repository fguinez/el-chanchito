"use client";

import { useEffect, useState } from "react";
import { getJson } from "@/lib/api-json";
import type { CategorySpendResponse } from "@/lib/category-spend";

const isSpend = (body: CategorySpendResponse) =>
  Array.isArray(body.categories) && Number.isFinite(body.total);

/**
 * GET /api/categories/spend for `query` (a URL query string). Each result
 * remembers the query it answers, so a new query reads as loading (or as its
 * own error) instead of showing the previous one's figures; bumping
 * `refreshKey` refetches the same query and keeps its figures (or its error)
 * meanwhile, with `refreshing` set; `retry` does the same from here. An
 * empty `query` fetches nothing (a split the caller does not need).
 *
 * With `keepPrevious`, a new query keeps the last figures as `data` (with
 * `stale` set) until its own arrive, so a chart can animate from the old
 * shape to the new one instead of remounting.
 *
 * `refreshing` says the figures are from before the last `refreshKey` bump, for
 * a caller that compares two requests.
 */
export function useCategorySpend(
  query: string,
  refreshKey = 0,
  { keepPrevious = false }: { keepPrevious?: boolean } = {}
): {
  data: CategorySpendResponse | null;
  error: boolean;
  stale: boolean;
  refreshing: boolean;
  retry: () => void;
} {
  const [retries, setRetries] = useState(0);
  const attempt = refreshKey + retries;
  const retry = () => setRetries((n) => n + 1);
  const [result, setResult] = useState<{
    query: string;
    attempt: number;
    data: CategorySpendResponse | null;
    error: boolean;
  } | null>(null);

  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    getJson<CategorySpendResponse>(`/api/categories/spend?${query}`, isSpend, {
      signal: controller.signal,
    })
      .then((body: CategorySpendResponse) => {
        if (!controller.signal.aborted) setResult({ query, attempt, data: body, error: false });
      })
      .catch(() => {
        if (!controller.signal.aborted) setResult({ query, attempt, data: null, error: true });
      });
    return () => controller.abort();
  }, [query, attempt]);

  const refreshing = result !== null && result.attempt !== attempt;
  if (result?.query === query) {
    return { data: result.data, error: result.error, stale: false, refreshing, retry };
  }
  if (keepPrevious && result?.data) {
    return { data: result.data, error: false, stale: true, refreshing, retry };
  }
  return { data: null, error: false, stale: false, refreshing, retry };
}
