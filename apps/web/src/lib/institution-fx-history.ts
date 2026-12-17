// The daily history of the exchange rate an institution applies to a product
// (exchange_rate_observations, V057), set against the market rate of the same
// days for the product page's "Evolución del tipo de cambio" card. Plain
// functions, no components or database, so they can be unit tested.

import { withMarketRates } from "@/lib/fx-history";
import { dayStartMs, formatPercent } from "@/lib/utils";

/** The card shows from this many distinct days of institution rates. */
export const INSTITUTION_FX_MIN_DAYS = 3;

/** The product API returns at most this many latest days (about five years). */
export const INSTITUTION_FX_MAX_DAYS = 1825;

export interface ExchangeRateHistoryPoint {
  /** Plain YYYY-MM-DD: the day the rate is valid for. */
  date: string;
  /** `quote` units per one `base` unit. */
  rate: number;
}

/** The observations of the scope the product's current rate comes from. */
export interface ExchangeRateHistory {
  scope: "product" | "institution";
  base: string;
  quote: string;
  /** Spanish label of where the latest observation was read. */
  source: string;
  /** One per day, oldest first. */
  points: ExchangeRateHistoryPoint[];
}

/** An observation row as the product route reads it, newest first. */
export interface ExchangeRateObservationRow {
  observedOn: string;
  /** NUMERIC comes back as a string from postgres-js. */
  rate: string | number;
  source: string;
}

/** The history from rows read newest first; null when there are none. */
export function toExchangeRateHistory(
  rows: ExchangeRateObservationRow[],
  scope: ExchangeRateHistory["scope"],
  base: string,
  quote: string
): ExchangeRateHistory | null {
  const points = rows
    .map((row) => ({ date: row.observedOn, rate: Number(row.rate) }))
    .filter((point) => Number.isFinite(point.rate) && point.rate > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (points.length === 0) return null;
  return { scope, base, quote, source: rows[0].source, points };
}

/** Whether the history has enough distinct days to chart. */
export function showsInstitutionFxHistory(
  history: ExchangeRateHistory | null
): history is ExchangeRateHistory {
  if (!history) return false;
  return new Set(history.points.map((p) => p.date)).size >= INSTITUTION_FX_MIN_DAYS;
}

/** One chart day: `t` is its local midnight (epoch ms). */
export interface InstitutionFxDay {
  t: number;
  date: string;
  rate: number;
  /** The market rate that day (`withMarketRates`); null when none applies. */
  market: number | null;
  /** rate / market - 1: positive when the institution charges more per unit
   *  of the foreign base currency than the market; null without a market. */
  spread: number | null;
}

/** The institution's points with the market rate and spread of each day.
 *  `market` is oldest first. */
export function buildInstitutionFxDays(
  points: ExchangeRateHistoryPoint[],
  market: { date: string; rate: number }[]
): InstitutionFxDay[] {
  const days = points.map((p) => ({ t: dayStartMs(p.date), date: p.date, rate: p.rate }));
  return withMarketRates(days, market).map((day) => ({
    ...day,
    spread: day.market != null ? day.rate / day.market - 1 : null,
  }));
}

export interface InstitutionFxSummary {
  /** Calendar days from the first to the last of them. */
  spanDays: number;
  firstRate: number;
  lastRate: number;
  /** lastRate - firstRate, in quote units. */
  change: number;
  /** change / firstRate, as a fraction. */
  changeRatio: number;
  /** Over the days with a market rate; all null when none has one. */
  averageSpread: number | null;
  minSpread: number | null;
  maxSpread: number | null;
}

/** The period summary over `days` (oldest first, at least one). */
export function summarizeInstitutionFx(days: InstitutionFxDay[]): InstitutionFxSummary {
  const first = days[0];
  const last = days[days.length - 1];
  const spreads = days.flatMap((d) => (d.spread != null ? [d.spread] : []));
  const hasSpreads = spreads.length > 0;
  return {
    spanDays: Math.round((dayStartMs(last.date) - dayStartMs(first.date)) / 86_400_000),
    firstRate: first.rate,
    lastRate: last.rate,
    change: last.rate - first.rate,
    changeRatio: last.rate / first.rate - 1,
    averageSpread: hasSpreads ? spreads.reduce((a, b) => a + b, 0) / spreads.length : null,
    minSpread: hasSpreads ? Math.min(...spreads) : null,
    maxSpread: hasSpreads ? Math.max(...spreads) : null,
  };
}

/** The days inside a [min, max] ms window; all of them for null ("all"). */
export function daysInWindow(
  days: InstitutionFxDay[],
  window: [number, number] | null
): InstitutionFxDay[] {
  if (!window) return days;
  const [min, max] = window;
  return days.filter((d) => d.t >= min && d.t <= max);
}

/** "1,2% sobre mercado" / "0,5% bajo mercado" for a spread fraction; "igual
 *  al mercado" when it rounds to zero. */
export function spreadLabel(spread: number): string {
  const pct = formatPercent(Math.abs(spread) * 100);
  if (pct === formatPercent(0)) return "igual al mercado";
  return spread > 0 ? `${pct} sobre mercado` : `${pct} bajo mercado`;
}

/** "Promedio 1,8% sobre mercado · rango +0,9% a +2,6% · variación +1,5% en 40
 *  días"; only the variation when no day has a market rate. */
export function institutionFxSummaryText(summary: InstitutionFxSummary): string {
  const days = summary.spanDays === 1 ? "día" : "días";
  const variation = `${formatPercent(summary.changeRatio * 100, { signed: true })} en ${summary.spanDays} ${days}`;
  const { averageSpread, minSpread, maxSpread } = summary;
  if (averageSpread == null || minSpread == null || maxSpread == null) {
    return `Variación ${variation}`;
  }
  const range = (value: number) => formatPercent(value * 100, { signed: true });
  return [
    `Promedio ${spreadLabel(averageSpread)}`,
    `rango ${range(minSpread)} a ${range(maxSpread)}`,
    `variación ${variation}`,
  ].join(" · ");
}
