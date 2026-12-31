// Monitor adjustments ("variaciones", V040): the API shape of a linked
// transaction with its effect on the thresholds, the per-day grouping the
// monitor page renders, its search (across every month, grouped by month),
// and small request helpers the routes share. Pure and engine-free, so the
// client card can import it; the effects are computed in effects.ts, and how
// a variación moves the thresholds lives in evaluate.ts (thresholdShift,
// adjustmentOnDate) and undo.ts.

import { matchesTransactionSearch } from "@/lib/transaction-search";
import {
  getAdjustmentEnd,
  getMonthEnd,
  getNextDay,
  type AdjustmentRange,
} from "./dates";
import type { MonitorAdjustment } from "./types";
import type { ValidationResult } from "./validate";

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** The optional `?month=YYYY-MM` list filter; null when absent. */
export function parseMonthParam(
  raw: string | null
): ValidationResult<string | null> {
  if (raw == null) return { ok: true, value: null };
  if (!MONTH_RE.test(raw)) {
    return {
      ok: false,
      status: 400,
      error: "Invalid 'month', expected YYYY-MM",
      field: "month",
    };
  }
  return { ok: true, value: raw };
}

/** The 400 for an end date before the transaction's own. */
export const END_BEFORE_START = {
  error: "Must not be before the transaction's date",
  field: "endDate",
};

/** Whether a failed write broke a foreign key (Postgres 23503), e.g. the
 *  monitor was deleted meanwhile. Drizzle wraps the driver error in `cause`. */
export function isForeignKeyViolation(error: unknown): boolean {
  return hasPgCode(error, "23503");
}

/** Whether a failed write broke a unique constraint (Postgres 23505). */
export function isUniqueViolation(error: unknown): boolean {
  return hasPgCode(error, "23505");
}

function hasPgCode(error: unknown, code: string): boolean {
  for (let e: unknown = error, depth = 0; e != null && depth < 3; depth++) {
    if (typeof e !== "object") return false;
    if ((e as { code?: unknown }).code === code) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/** A variación as loaded: the link plus what the card shows of its
 *  transaction (display description, product) and whether it was deleted. */
export type MonitorAdjustmentRow = MonitorAdjustment & {
  id: string;
  monitorId: string;
  createdAt: Date | string;
  updatedAt: Date | string;
  /** What to show: the custom description or alias, else the scraped text. */
  description: string;
  /** The scraped (or manual) text, which the card's search also matches. */
  rawDescription: string;
  /** Display name (see lib/product-names). */
  productName: string;
  productCurrency: string;
  institutionSlug: string;
  institutionName: string;
  deleted: boolean;
};

/** The API shape: the row plus its effect on the alert threshold right now
 *  (see effects.ts), in the monitor currency. */
export type ApiMonitorAdjustment = MonitorAdjustmentRow & {
  /** Whether the monitor (left side or a threshold) reads a field undoing
   *  it moves. */
  affects: boolean;
  /** This variación alone; null when deleted or when the monitor has no
   *  data to compute it. */
  effect: number | null;
};

/** What the alert threshold carries from `day` until the next entry's day
 *  (see effects.ts buildAdjustmentTotals); null without data. */
export type AdjustmentTotal = { day: string; total: number | null };

type GroupableAdjustment = AdjustmentRange & { deleted: boolean };

export type AdjustmentDay<A extends GroupableAdjustment> = {
  day: string;
  /** The variaciones that start applying that day (on day 1, also the ones
   *  still in effect from an earlier month), in the order given. */
  entries: A[];
  /** The ones that no longer apply from that day on. */
  ended: A[];
  /** What the day adds to the month's shift, which starts from 0 (so day 1
   *  includes the ones still in effect); null if it has no data. */
  dayTotal: number | null;
  /** What the alert threshold carries from this day until the next one
   *  listed. */
  runningTotal: number | null;
};

/** One month's (YYYY-MM) variaciones grouped per day they start or stop
 *  applying, oldest day first, with the server's `totals`. One that covers
 *  several months is listed in each. */
export function groupAdjustmentsByDay<A extends GroupableAdjustment>(
  adjustments: readonly A[],
  totals: readonly AdjustmentTotal[],
  month: string
): AdjustmentDay<A>[] {
  const first = `${month}-01`;
  const last = getMonthEnd(first);
  const byDay = new Map<string, { entries: A[]; ended: A[] }>();
  const dayOf = (day: string) => {
    const group = byDay.get(day) ?? { entries: [], ended: [] };
    byDay.set(day, group);
    return group;
  };
  for (const adjustment of adjustments) {
    const start = adjustment.transactionDate;
    const end = getAdjustmentEnd(adjustment);
    if (start > last || (start < first && end < first)) continue;
    dayOf(start < first ? first : start).entries.push(adjustment);
    if (!adjustment.deleted && start <= end && end < last) {
      dayOf(getNextDay(end)).ended.push(adjustment);
    }
  }

  const totalOn = (day: string) => {
    const step = totals.findLast((t) => t.day <= day);
    return step ? step.total : 0;
  };
  let previous: number | null = 0;
  return [...byDay.keys()].sort().map((day) => {
    const runningTotal = totalOn(day);
    const dayTotal =
      runningTotal == null || previous == null
        ? null
        : Number((runningTotal - previous).toFixed(8)) || 0;
    previous = runningTotal;
    return { day, ...byDay.get(day)!, dayTotal, runningTotal };
  });
}

/** The variaciones a search keeps (see lib/transaction-search: each word in
 *  the display or the raw description), grouped by their transaction's month
 *  (YYYY-MM), newest month first. Each month lists its entries in the month
 *  view's order (groupAdjustmentsByDay: oldest day first, a day's entries in
 *  the order given). */
export function searchAdjustmentsByMonth<
  A extends {
    transactionDate: string;
    description: string;
    rawDescription: string;
  },
>(adjustments: readonly A[], tokens: readonly string[]): { month: string; entries: A[] }[] {
  const byMonth = new Map<string, A[]>();
  for (const adjustment of adjustments) {
    if (
      !matchesTransactionSearch(
        tokens,
        adjustment.description,
        adjustment.rawDescription
      )
    ) {
      continue;
    }
    const month = adjustment.transactionDate.slice(0, 7);
    const entries = byMonth.get(month) ?? [];
    entries.push(adjustment);
    byMonth.set(month, entries);
  }
  return [...byMonth.keys()]
    .sort()
    .reverse()
    .map((month) => ({
      month,
      // A stable sort: same-day entries keep the order given.
      entries: byMonth
        .get(month)!
        .sort((a, b) =>
          a.transactionDate < b.transactionDate
            ? -1
            : a.transactionDate > b.transactionDate
              ? 1
              : 0
        ),
    }));
}
