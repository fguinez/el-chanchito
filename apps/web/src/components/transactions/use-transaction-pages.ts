"use client";

// The rows of a paged transaction list: the first page of a filter set, more
// on demand, and a reload of everything shown after an edit.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  appendRows,
  fetchTransactionRows,
  type TransactionPosition,
} from "@/lib/transactions-page";

/** How many rows a "Cargar más" click adds (and the first page size). */
export const PAGE_SIZE = 50;

interface Pages<T> {
  rows: T[];
  hasMore: boolean;
  /** The filter set `rows` answer; null before the first response. */
  filterQuery: string | null;
  /** The load from the top that settled last (see `load` below). */
  loadId: number;
  /** What failed since: that load, or the page after `rows`. */
  failed: "load" | "page" | null;
  /** What it threw. */
  error: unknown;
}

/**
 * The transactions matching `filterQuery`. A new filter set starts over on the
 * first page; a new `refreshKey` reloads as many rows as are on screen, which
 * stay there meanwhile. `isRow` must keep its identity between renders.
 */
export function useTransactionPages<T extends TransactionPosition>(
  filterQuery: string,
  refreshKey: number,
  isRow?: (row: T) => boolean
) {
  const [pages, setPages] = useState<Pages<T>>({
    rows: [],
    hasMore: false,
    filterQuery: null,
    loadId: -1,
    failed: null,
    error: null,
  });
  // Each load from the top has its own id, so leaving a filter set and coming
  // back before the answer still counts as pending. A change starts one in the
  // same render.
  const [load, setLoad] = useState({ filterQuery, refreshKey, id: 0 });
  if (load.filterQuery !== filterQuery || load.refreshKey !== refreshKey) {
    setLoad({ filterQuery, refreshKey, id: load.id + 1 });
  }
  const [loadingMore, setLoadingMore] = useState(false);
  /** The rows a refresh brings back: those shown, plus a page on its way. */
  const wanted = useRef({ filterQuery, count: PAGE_SIZE });
  /** The one request in flight; aborted so a slower older response can never
   *  overwrite a newer one. */
  const request = useRef<AbortController | null>(null);

  useEffect(() => {
    const { filterQuery, id } = load;
    if (wanted.current.filterQuery !== filterQuery) {
      wanted.current = { filterQuery, count: PAGE_SIZE };
    }
    const controller = new AbortController();
    const { signal } = controller;
    request.current = controller;
    fetchTransactionRows<T>(filterQuery, {
      after: null,
      count: wanted.current.count,
      signal,
      isRow,
    })
      .then((page) => {
        if (signal.aborted) return;
        setLoadingMore(false);
        setPages({ ...page, filterQuery, loadId: id, failed: null, error: null });
      })
      .catch((error) => {
        if (signal.aborted) return;
        console.error(error);
        setLoadingMore(false);
        // A failed refresh keeps the rows; another filter set's are dropped.
        setPages((shown) => ({
          ...(shown.filterQuery === filterQuery
            ? shown
            : { rows: [], hasMore: false }),
          filterQuery,
          loadId: id,
          failed: "load",
          error,
        }));
      });
    // Also drops a "Cargar más" started since.
    return () => request.current?.abort();
  }, [load, isRow]);

  const settled = pages.loadId === load.id;
  const last = pages.rows.at(-1);
  const shown = pages.rows.length;
  // Not after a failed load: the rows shown may be out of date.
  const canLoadMore =
    settled && pages.failed !== "load" && pages.hasMore && !loadingMore;

  const loadMore = useCallback(() => {
    if (!canLoadMore || !last) return;
    request.current?.abort();
    wanted.current = { filterQuery, count: shown + PAGE_SIZE };
    const controller = new AbortController();
    const { signal } = controller;
    request.current = controller;
    setLoadingMore(true);
    fetchTransactionRows<T>(filterQuery, {
      after: last,
      count: PAGE_SIZE,
      signal,
      isRow,
    })
      .then((page) => {
        if (signal.aborted) return;
        setLoadingMore(false);
        setPages((current) => ({
          ...current,
          rows: appendRows(current.rows, page.rows),
          hasMore: page.hasMore,
          failed: null,
          error: null,
        }));
      })
      .catch((error) => {
        if (signal.aborted) return;
        console.error(error);
        wanted.current = { filterQuery, count: shown };
        setLoadingMore(false);
        setPages((current) => ({ ...current, failed: "page", error }));
      });
  }, [canLoadMore, filterQuery, last, shown, isRow]);

  /** Loads from the top again, as many rows as are shown. */
  const reload = useCallback(
    () => setLoad((current) => ({ ...current, id: current.id + 1 })),
    []
  );

  return {
    rows: pages.rows,
    hasMore: pages.hasMore,
    /** The filter set `rows` answer (null before the first response): rows
     *  from another one are stale and read as loading. */
    loadedFilterQuery: pages.filterQuery,
    /** What failed last: "load" is retried with `reload`, "page" with
     *  `loadMore`. */
    failed: pages.failed,
    error: pages.error,
    /** A load from the top is in flight. */
    loading: !settled,
    reload,
    loadingMore,
    canLoadMore,
    loadMore,
  };
}
