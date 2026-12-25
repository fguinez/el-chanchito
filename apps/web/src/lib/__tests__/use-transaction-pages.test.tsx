// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PAGE_SIZE, useTransactionPages } from "@/components/transactions/use-transaction-pages";
import { MAX_TRANSACTIONS_LIMIT, transactionCursor } from "@/lib/transactions-page";

// The Gastos list's paging against a stand-in for GET /api/transactions that
// honours `after` and `limit` and refuses a limit over the maximum, as the
// route does. Rows and ids are synthetic.

interface Row {
  id: string;
  transactionDate: string;
  createdAt: string;
}

const row = (n: number, day = "2026-01-15"): Row => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  transactionDate: day,
  createdAt: "2026-01-20T12:00:00.000Z",
});
/** `count` rows of one day, in the list's order (id descending). */
const sameDay = (count: number) =>
  Array.from({ length: count }, (_, i) => row(count - i));

let table: Row[] = [];
let failing = false;
/** While set, answers wait for `release`, in the order it is called. */
let held: { params: URLSearchParams; release: () => void }[] | null = null;
const requests: URLSearchParams[] = [];

beforeEach(() => {
  failing = false;
  held = null;
  requests.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (url: string) => {
    const params = new URL(url, "https://dashboard.example").searchParams;
    requests.push(params);
    // Ignores the abort signal: a late answer must be harmless regardless.
    if (held) {
      const queue = held;
      await new Promise<void>((release) => queue.push({ params, release }));
    }
    const limit = Number(params.get("limit"));
    if (failing || limit > MAX_TRANSACTIONS_LIMIT) {
      return Response.json({ error: "refused" }, { status: 400 });
    }
    const after = params.get("after");
    const below = after ? table.filter((r) => transactionCursor(r) < after) : table;
    return Response.json(below.slice(0, limit));
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function open(filterQuery = "month=2026-01-01") {
  const hook = renderHook(
    ({ filter, refresh }) => useTransactionPages<Row>(filter, refresh),
    { initialProps: { filter: filterQuery, refresh: 0 } }
  );
  await waitFor(() => expect(hook.result.current.loadedFilterQuery).not.toBeNull());
  const loadMore = async () => {
    act(() => hook.result.current.loadMore());
    await waitFor(() => expect(hook.result.current.loadingMore).toBe(false));
  };
  return { ...hook, loadMore };
}

describe("useTransactionPages", () => {
  it("reaches every one of 621 same-day rows, each once", async () => {
    table = sameDay(621);
    const { result, loadMore } = await open();

    while (result.current.hasMore) await loadMore();

    expect(result.current.rows).toEqual(table);
    expect(requests).toHaveLength(Math.ceil(621 / PAGE_SIZE));
  });

  it("offers no further page when the last one is exactly full", async () => {
    table = sameDay(PAGE_SIZE);
    const { result } = await open();

    expect(result.current.rows).toHaveLength(PAGE_SIZE);
    expect(result.current.hasMore).toBe(false);
  });

  it("reloads everything shown on a refresh, past the request maximum", async () => {
    table = sameDay(621);
    const { result, loadMore, rerender } = await open();
    while (result.current.rows.length < 550) await loadMore();
    table = table.slice(1);

    rerender({ filter: "month=2026-01-01", refresh: 1 });

    await waitFor(() => expect(result.current.rows[0]).toEqual(table[0]));
    expect(result.current.rows).toEqual(table.slice(0, 550));
    expect(result.current.canLoadMore).toBe(true);
  });

  it("starts a new filter set over on the first page", async () => {
    table = sameDay(200);
    const { result, loadMore, rerender } = await open();
    await loadMore();

    rerender({ filter: "month=2026-02-01", refresh: 0 });

    await waitFor(() =>
      expect(result.current.loadedFilterQuery).toBe("month=2026-02-01")
    );
    expect(result.current.rows).toHaveLength(PAGE_SIZE);
  });

  it("moves, not repeats, a row whose date changed between pages", async () => {
    table = sameDay(80);
    const { result, loadMore } = await open();
    const moved = { ...table[0], transactionDate: "2026-01-01" };
    table = [...table.slice(1), moved];

    await loadMore();

    expect(result.current.rows).toEqual(table);
  });

  it("keeps the rows and reports a failed page, which a new click retries", async () => {
    table = sameDay(80);
    const { result, loadMore } = await open();
    failing = true;
    await loadMore();
    expect(result.current).toMatchObject({ failed: "page", canLoadMore: true });
    expect(result.current.rows).toHaveLength(PAGE_SIZE);

    failing = false;
    await loadMore();

    expect(result.current.failed).toBeNull();
    expect(result.current.rows).toEqual(table);
  });

  it("drops another filter set's rows when the new one fails to load", async () => {
    table = sameDay(80);
    const { result, rerender } = await open();
    failing = true;

    rerender({ filter: "month=2026-02-01", refresh: 0 });

    await waitFor(() => expect(result.current.failed).toBe("load"));
    expect(result.current).toMatchObject({ rows: [], hasMore: false });
  });

  it("waits for the reload after leaving a filter set and coming back", async () => {
    table = sameDay(400);
    const { result, loadMore, rerender } = await open("q=a");
    await loadMore();
    held = [];
    rerender({ filter: "q=b", refresh: 0 });
    rerender({ filter: "q=a", refresh: 0 });

    act(() => result.current.loadMore());
    expect(result.current.canLoadMore).toBe(false);
    expect(held).toHaveLength(2);

    const [late, current] = held;
    held = null;
    current.release();
    await waitFor(() => expect(result.current.canLoadMore).toBe(true));
    await act(async () => late.release());
    while (result.current.hasMore) await loadMore();
    expect(result.current.rows).toEqual(table);
  });

  it("ignores a page that answers after the filter changed", async () => {
    table = sameDay(200);
    const { result, rerender } = await open("q=a");
    held = [];
    act(() => result.current.loadMore());
    const [late] = held;
    held = null;
    rerender({ filter: "q=b", refresh: 0 });
    await waitFor(() => expect(result.current.loadedFilterQuery).toBe("q=b"));

    await act(async () => late.release());

    expect(result.current.rows).toEqual(table.slice(0, PAGE_SIZE));
  });

  it("asks for as many rows as are shown after a failed page", async () => {
    table = sameDay(200);
    const { loadMore, rerender, result } = await open();
    failing = true;
    await loadMore();
    failing = false;

    rerender({ filter: "month=2026-01-01", refresh: 1 });

    await waitFor(() => expect(result.current.failed).toBeNull());
    expect(result.current.rows).toHaveLength(PAGE_SIZE);
  });

  it("retries a failed refresh from the top, never below stale rows", async () => {
    table = sameDay(200);
    const { result, loadMore, rerender } = await open();
    await loadMore();
    failing = true;
    rerender({ filter: "month=2026-01-01", refresh: 1 });
    await waitFor(() => expect(result.current.failed).toBe("load"));
    expect(result.current.canLoadMore).toBe(false);
    failing = false;
    table = table.slice(1);

    act(() => result.current.reload());

    await waitFor(() => expect(result.current.failed).toBeNull());
    expect(result.current.rows).toEqual(table.slice(0, 2 * PAGE_SIZE));
  });
});
