// Variación effects (V040): which products a monitor reads, and what each
// linked transaction moves in its thresholds right now. Pure; the API routes
// call it with today's catalog and rates.

import type { ProductKind } from "@chanchito/product-model";
import type {
  AdjustmentTotal,
  ApiMonitorAdjustment,
  MonitorAdjustmentRow,
} from "./adjustments";
import {
  primaryThresholdIndex,
  thresholdShift,
  type EvalContext,
} from "./evaluate";
import { getAdjustmentEnd, getNextDay, isAdjustmentInRange } from "./dates";
import { ExprError, collectRefs, parseExpression, type Expr } from "./expr";
import type { MonitorAdjustment } from "./types";
import { undoMoves } from "./undo";

/** The parsed expression, or null when it does not parse. */
function parseOrNull(expression: string): Expr | null {
  try {
    return parseExpression(expression);
  } catch (e) {
    if (e instanceof ExprError) return null;
    throw e;
  }
}

/** The monitor parts a variación is evaluated against (stored uuid form). */
export type MonitorExpressions = {
  expression: string;
  thresholds: readonly { severity: string; expression: string }[];
};

/** Every expression of a monitor that parses: the left one, then each
 *  threshold (null where one does not parse). */
function parseAll(monitor: MonitorExpressions): (Expr | null)[] {
  return [monitor.expression, ...monitor.thresholds.map((t) => t.expression)].map(
    parseOrNull
  );
}

/** Ids of the products a monitor references, in its left expression or any
 *  threshold: the only ones whose transactions can be variaciones of it. */
export function monitorProductIds(monitor: MonitorExpressions): string[] {
  const ids = new Set<string>();
  for (const expr of parseAll(monitor)) {
    if (expr == null) continue;
    for (const ref of collectRefs(expr)) {
      if (ref.productId != null) ids.add(ref.productId);
    }
  }
  return [...ids];
}

/** Whether undoing a transaction of `productId` moves any field the monitor
 *  reads (left side or a threshold). */
export function affectsMonitor(
  monitor: MonitorExpressions,
  productId: string,
  kind: ProductKind | undefined
): boolean {
  if (kind == null) return false;
  return parseAll(monitor).some(
    (expr) =>
      expr != null &&
      collectRefs(expr).some(
        (ref) => ref.productId === productId && undoMoves(kind, ref.field)
      )
  );
}

/** What undoing some variaciones together shifts the monitor's primary
 *  threshold by, with `ctx`; null when there is no data to compute it. */
function buildPrimaryShift(
  monitor: MonitorExpressions,
  ctx: EvalContext
): (adjustments: readonly MonitorAdjustment[]) => number | null {
  const left = parseOrNull(monitor.expression);
  const primary = monitor.thresholds[primaryThresholdIndex(monitor.thresholds)];
  const threshold = primary ? parseOrNull(primary.expression) : null;
  if (left == null || (primary != null && threshold == null)) return () => null;
  return (adjustments) => {
    const result = thresholdShift(left, threshold, adjustments, ctx);
    return result.ok ? result.value : null;
  };
}

/**
 * Each row's current effect on the monitor's primary threshold (the alert
 * one, as the evaluation's `adjustment`), evaluated with `ctx` (today's
 * products and rates) whatever the row's dates, so a past month still shows
 * what its variaciones would move now. A variación of a product the monitor
 * does not read has effect 0; null when there is no data to compute it.
 */
export function withEffects(
  rows: readonly MonitorAdjustmentRow[],
  monitor: MonitorExpressions,
  ctx: EvalContext
): ApiMonitorAdjustment[] {
  const shift = buildPrimaryShift(monitor, ctx);
  return rows.map((row) => ({
    ...row,
    affects: affectsMonitor(
      monitor,
      row.productId,
      ctx.products.get(row.productId)?.kind
    ),
    effect: row.deleted ? null : shift([row]),
  }));
}

/**
 * The combined shift of the variaciones in effect, as steps: one entry per
 * day the set changes (one starts, or the day after one ends), oldest first,
 * each holding until the next. Evaluated with `ctx`, like withEffects.
 */
export function buildAdjustmentTotals(
  rows: readonly MonitorAdjustmentRow[],
  monitor: MonitorExpressions,
  ctx: EvalContext
): AdjustmentTotal[] {
  const shift = buildPrimaryShift(monitor, ctx);
  const live = rows.filter(
    (row) => !row.deleted && row.transactionDate <= getAdjustmentEnd(row)
  );
  const days = new Set(
    live.flatMap((row) => [row.transactionDate, getNextDay(getAdjustmentEnd(row))])
  );
  return [...days].sort().map((day) => {
    const inEffect = live.filter((row) => isAdjustmentInRange(row, day));
    return { day, total: inEffect.length === 0 ? 0 : shift(inEffect) };
  });
}
