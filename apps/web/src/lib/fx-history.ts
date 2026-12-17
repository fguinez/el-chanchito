// The exchange rate each foreign-currency purchase was billed at, implied by
// its billed and original amounts (V054), grouped per merchant currency for
// the product page's "Tipo de cambio" card. Plain functions, no components,
// so they can be unit tested.

import { dayStartMs } from "@/lib/utils";

/** A currency gets its chart from this many purchases... */
export const FX_MIN_TRANSACTIONS = 5;
/** ...spread over at least this many distinct days. */
export const FX_MIN_DAYS = 3;

/** The fields of a product transaction the rate needs. */
export interface FxTransactionInput {
  id: string;
  description: string;
  amount: number;
  transactionDate: string;
  originalAmount: number | null;
  originalCurrency: string | null;
}

/** One purchase, inside its day's point. */
export interface FxPurchase {
  id: string;
  description: string;
  /** Units of `quote` per one unit of `base`. */
  rate: number;
  /** Absolute billed amount, the weight of the averages. */
  billed: number;
}

/** One day on the chart: `t` is its local midnight (epoch ms). `rate` is the
 *  day's billed-weighted average; `range` is [min, max] for the band. */
export interface FxDayPoint {
  t: number;
  date: string;
  rate: number;
  min: number;
  max: number;
  median: number;
  range: [number, number];
  purchases: FxPurchase[];
  /** The market rate that day (`withMarketRates`); null when none applies. */
  market?: number | null;
}

export interface FxRateSeries {
  /** The merchant's currency. */
  currency: string;
  /** The rate reads "1 base = rate quote", the stronger currency as base. */
  base: string;
  quote: string;
  /** One per day, oldest first. */
  points: FxDayPoint[];
  /** Purchases behind the points. */
  purchaseCount: number;
  /** Billed-amount weighted average rate over every point. */
  average: number;
}

/** Billed per original unit; null when the pair can't give a rate (zero
 *  amounts, opposite signs such as a refund paired with a charge). */
function impliedRate(billed: number, original: number): number | null {
  if (billed === 0 || original === 0) return null;
  if (Math.sign(billed) !== Math.sign(original)) return null;
  const rate = billed / original;
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

function weightedAverage(purchases: FxPurchase[]): number {
  const total = purchases.reduce((sum, p) => sum + p.billed, 0);
  return purchases.reduce((sum, p) => sum + p.rate * p.billed, 0) / total;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** One series per merchant currency with enough purchases to chart, by
 *  `FX_MIN_TRANSACTIONS` and `FX_MIN_DAYS`. Refunds (positive amounts) are
 *  left out: a reversal is billed at the original purchase's rate or the
 *  day's, and either would distort the series. */
export function buildFxRateSeries(
  transactions: FxTransactionInput[],
  productCurrency: string
): FxRateSeries[] {
  const byCurrency = new Map<string, { tx: FxTransactionInput; rate: number }[]>();
  for (const tx of transactions) {
    const currency = tx.originalCurrency;
    if (!currency || currency === productCurrency) continue;
    if (tx.originalAmount == null || tx.amount >= 0) continue;
    const rate = impliedRate(tx.amount, Number(tx.originalAmount));
    if (rate == null) continue;
    const list = byCurrency.get(currency) ?? [];
    list.push({ tx, rate });
    byCurrency.set(currency, list);
  }

  const series: FxRateSeries[] = [];
  for (const [currency, rows] of byCurrency) {
    const days = new Set(rows.map((r) => r.tx.transactionDate));
    if (rows.length < FX_MIN_TRANSACTIONS || days.size < FX_MIN_DAYS) continue;

    // "1 USD = 950 CLP" reads better than "1 CLP = 0.00105 USD".
    const invert = median(rows.map((r) => r.rate)) < 1;
    const byDay = new Map<string, FxPurchase[]>();
    for (const { tx, rate } of rows) {
      const list = byDay.get(tx.transactionDate) ?? [];
      list.push({
        id: tx.id,
        description: tx.description,
        rate: invert ? 1 / rate : rate,
        billed: Math.abs(tx.amount),
      });
      byDay.set(tx.transactionDate, list);
    }
    const points = [...byDay]
      .map(([date, purchases]): FxDayPoint => {
        const rates = purchases.map((p) => p.rate);
        const min = Math.min(...rates);
        const max = Math.max(...rates);
        return {
          t: dayStartMs(date),
          date,
          rate: weightedAverage(purchases),
          min,
          max,
          median: median(rates),
          range: [min, max],
          purchases: purchases.sort((a, b) => b.billed - a.billed),
        };
      })
      .sort((a, b) => a.t - b.t);
    const average = weightedAverage(points.flatMap((p) => p.purchases));
    series.push({
      currency,
      base: invert ? productCurrency : currency,
      quote: invert ? currency : productCurrency,
      points,
      purchaseCount: rows.length,
      average,
    });
  }
  return series.sort((a, b) => b.purchaseCount - a.purchaseCount);
}

/** Caps a market-rates range: the CLP source is fetched one year per request. */
export const MARKET_RATES_MAX_YEARS = 5;

/** How many days back a weekend or holiday purchase may take the last
 *  published market rate from. */
export const MARKET_LOOKBACK_DAYS = 4;

/** Each point (a day: `date` and its local midnight `t`, oldest first) with
 *  the market rate of its day: the latest published on or before it, within
 *  `MARKET_LOOKBACK_DAYS`. `market` is oldest first. */
export function withMarketRates<P extends { t: number; date: string }>(
  points: P[],
  market: { date: string; rate: number }[]
): (P & { market: number | null })[] {
  let i = -1;
  return points.map((point) => {
    while (i + 1 < market.length && market[i + 1].date <= point.date) i++;
    const hit = i >= 0 ? market[i] : null;
    // Whole calendar days, so a 25-hour DST day doesn't push the limit out.
    const fresh =
      hit != null &&
      Math.round((point.t - dayStartMs(hit.date)) / 86_400_000) <= MARKET_LOOKBACK_DAYS;
    return { ...point, market: fresh ? hit.rate : null };
  });
}
