// Paging over GET /api/transactions. The list runs newest first and, within a
// day, newest stored first (createdAt, then id), so every row has one fixed
// place; a page is resumed after the
// last row held (keyset), never by an offset, so a row a scraper inserts
// meanwhile neither repeats nor hides another one. Pure (no db, no next
// imports): the route, the Gastos page and the tests share it.

import { getJson, isListOf } from "@/lib/api-json";

/** Largest page GET /api/transactions returns. */
export const MAX_TRANSACTIONS_LIMIT = 500;

/** The fields that place a row in the list. */
export interface TransactionPosition {
  transactionDate: string;
  /** ISO timestamp. */
  createdAt: string;
  id: string;
}

/** The `after` query param that resumes the list below `row`. */
export function transactionCursor(row: TransactionPosition): string {
  return `${row.transactionDate}_${row.createdAt}_${row.id}`;
}

/** Splits an `after` param; the caller validates the parts. */
export function splitTransactionCursor(cursor: string): TransactionPosition {
  const [transactionDate, createdAt = "", id = ""] = cursor.split("_");
  return { transactionDate, createdAt, id };
}

export interface TransactionRows<T> {
  rows: T[];
  /** Whether the list goes on below the last of `rows`. */
  hasMore: boolean;
}

/** `rows` followed by the next `page`. A row whose date moved meanwhile can come
 *  back further down; only its later copy stays. */
export function appendRows<T extends TransactionPosition>(
  rows: readonly T[],
  page: readonly T[]
): T[] {
  const fresh = new Set(page.map((row) => row.id));
  return [...rows.filter((row) => !fresh.has(row.id)), ...page];
}

/**
 * The next `count` rows of a list below `after` (from the top when null), in
 * as many requests as the page limit takes. Each asks for one row more than it
 * needs, which tells whether the list goes on. Throws on a failed request, or on
 * a row `isRow` refuses.
 */
export async function fetchTransactionRows<T extends TransactionPosition>(
  filterQuery: string,
  { after, count, signal, isRow = () => true }: {
    after: TransactionPosition | null;
    count: number;
    signal?: AbortSignal;
    isRow?: (row: T) => boolean;
  }
): Promise<TransactionRows<T>> {
  let rows: T[] = [];
  for (;;) {
    const limit = Math.min(count + 1 - rows.length, MAX_TRANSACTIONS_LIMIT);
    const params = new URLSearchParams(filterQuery);
    params.set("limit", String(limit));
    const last = rows.at(-1) ?? after;
    if (last) params.set("after", transactionCursor(last));
    const page = await getJson<T[]>(
      `/api/transactions?${params}`,
      (body) => isListOf(body, isRow),
      { signal }
    );
    rows = appendRows(rows, page);
    if (rows.length > count) return { rows: rows.slice(0, count), hasMore: true };
    if (page.length < limit) return { rows, hasMore: false };
  }
}
