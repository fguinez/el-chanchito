// Recurring charges (Gastos > Recurrentes): the subscriptions and bills found
// in the movements, with their usual day, their cost, a price change and
// whether this month's charge is missing. Pure: the queries live in
// lib/recurring-charges-db.
//
// Precision over recall: a purchase wrongly called a subscription is worse
// than a missed one. Movements group by name (normalizeDescription), product
// and currency, and a series needs a regular monthly day AND a steady amount:
//  1. The whole group is one series: at most one charge a month.
//  2. Else the group splits into clearly different amounts (two plans of one
//     merchant), and the series found must explain almost all of it.
//  3. Else only a charge of exactly the same amount every month counts (a
//     subscription among other purchases, or behind a payment gateway).
// Weekly purchases fail all three: they come several times a month.
//
// Days are YYYY-MM-DD strings; `today` is the caller's calendar day.

import {
  descriptionTokens,
  normalizeDescription,
  tokenSimilarity,
} from "./category-suggestions";
import { fixedExpenseStatus, type ActiveWindow } from "./fixed-expenses";

/** Fewest charges a series is ever built from. */
export const MIN_CHARGES = 3;
/** How far back charges are read. */
export const HISTORY_DAYS = 460;
/** Days after the expected one before a charge can be called missing: more
 *  than the largest accepted offset, a weekend or a slow posting. */
export const MISSING_MARGIN_DAYS = 7;

/** Two consecutive charges this close have the same price (UF-indexed bills
 *  move a little every month). */
const SAME_PRICE = 0.02;
/** A larger jump is another price, not a rise: the series restarts there. */
const MAX_PRICE_STEP = 1.5;
/** Largest distance from the median amount, and the charges it takes. */
const NEAR_STABLE = { spread: 0.1, minCharges: 4 };
const VARIABLE = { spread: 0.35, minCharges: 6 };
/** Amounts further apart than this are separate plans of one merchant. */
const PLAN_GAP = 1.15;
/** Share of a merchant's charges its plans must explain together. */
const MIN_EXPLAINED = 0.8;
/** Same-amount charges needed when the rest of the group is unrelated. */
const MIN_EXACT_CHARGES = 4;
const REFUND_WINDOW_DAYS = 60;
/** How far from the expected day any movement with the same name still says
 *  the charge may have arrived. */
const ARRIVAL_WINDOW_DAYS = 10;
/** Cycles in a row such movements may stand in for the charge itself. */
const MAX_UNPROVEN_CYCLES = 2;

/** Gateways and movement words: a name made only of these is shared by
 *  unrelated merchants. */
const SHARED_NAME_WORDS = new Set(
  (
    "mercado mercadopago merpago webpay transbank flow khipu payu paypal sumup getnet haulmer " +
    "klap dlocal ebanx stripe kushki redelcom compraqui " +
    "transferencia transf traspaso tercero terceros un otro otros banco bancos cuenta cuentas " +
    "compras nacional internacional comercio web internet online aprobada tarjeta debito credito " +
    "automatico servicio servicios pagos cargos"
  ).split(" ")
);

/** Cash withdrawals and card payments: regular, but not a charge. */
const NOT_A_CHARGE =
  /\b(giro|giros|cajero|cajeros|atm)\b|\bpago (\w+ )?tarjeta\b|\bavance efectivo\b/;

const REFUND_WORDS =
  /\b(devolucion|reembolso|reversa|reverso|anulacion|anulada|refund|abono|nota credito)\b/g;

export interface ChargeRow {
  id: string;
  /** Raw description: what grouping reads. */
  description: string;
  /** What the dashboard shows. */
  label: string;
  productId: string;
  currency: string;
  /** Signed: negative is a charge. */
  amount: number;
  date: string;
  /** What the merchant charged in its own currency (V054). */
  originalAmount: number | null;
  originalCurrency: string | null;
  /** Read by a scraper, not typed in or imported from a file. */
  scraped: boolean;
  /** Proves that something arrived but is no evidence of a series: a pending
   *  movement, an internal transfer, or a row the user deleted. */
  arrivalOnly: boolean;
}

/** The last day each source of a product's movements is known to cover; null
 *  when unknown. */
export interface Coverage {
  scraped: string | null;
  entered: string | null;
}

export interface Occurrence {
  id: string;
  date: string;
  /** Positive, in the product's currency. */
  amount: number;
}

export interface PriceChange {
  /** Positive for a rise. */
  percent: number;
  /** Day of the first charge at the new price. */
  since: string;
}

/** `ok`: up to date or not due yet. `missing`: the due charge did not arrive,
 *  and the data covers the days it could have. `unknown`: it is due, but the
 *  data does not reach that far. */
export type RecurringStatus = "ok" | "missing" | "unknown";

export interface RecurringCharge {
  /** The id of its latest charge. */
  id: string;
  label: string;
  suggestedName: string;
  description: string;
  productId: string;
  currency: string;
  /** Whether the amount moves from month to month (a utility bill). */
  variable: boolean;
  /** Usual day of the month, 1 to 31 (31 reads "last day" in short months). */
  day: number;
  /** The latest amount, or the average of a variable one. */
  monthly: number;
  yearly: number;
  priceChange: PriceChange | null;
  status: RecurringStatus;
  /** The next expected day; the due one unless the status is `ok`. */
  expectedDate: string;
  /** Where the data ends, for `unknown`. */
  coveredThrough: string | null;
  /** The charges it was detected from, newest first. */
  occurrences: Occurrence[];
}

const DAY_MS = 86_400_000;

function toDayNumber(date: string): number {
  return Date.parse(`${date}T00:00:00Z`) / DAY_MS;
}

function toDate(dayNumber: number): string {
  return new Date(dayNumber * DAY_MS).toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  return toDate(toDayNumber(date) + days);
}

/** Months since year 0. */
function monthIndex(date: string): number {
  return Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;
}

/** Day number of `day` in a month, or of the month's last day when shorter. */
function dayInMonth(month: number, day: number): number {
  const year = Math.floor(month / 12);
  const lastDay = new Date(Date.UTC(year, (month % 12) + 1, 0)).getUTCDate();
  return Date.UTC(year, month % 12, Math.min(day, lastDay)) / DAY_MS;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** A charge with what the rules read. */
interface Charge {
  row: ChargeRow;
  day: number;
  /** In the merchant's currency when known, so a dollar price billed in pesos
   *  does not look like it changes with the exchange rate. */
  price: number;
}

interface Cadence {
  day: number;
  /** One month index per charge, strictly increasing. */
  months: number[];
}

/** The monthly day the charges keep, or null: at most one a month, never two
 *  months skipped in a row, few skips, and every charge near the same day. */
function monthlyCadence(charges: readonly Charge[], maxOffset = 4): Cadence | null {
  const n = charges.length;
  if (n < MIN_CHARGES) return null;
  const tolerance = Math.min(maxOffset, n === 3 ? 2 : n < 6 ? 3 : 4);
  let best: (Cadence & { total: number }) | null = null;
  for (let day = 1; day <= 31; day++) {
    const months: number[] = [];
    let total = 0;
    for (const charge of charges) {
      const month = monthIndex(charge.row.date);
      let nearest = month;
      let offset = Infinity;
      for (const candidate of [month - 1, month, month + 1]) {
        const distance = Math.abs(charge.day - dayInMonth(candidate, day));
        if (distance < offset) [nearest, offset] = [candidate, distance];
      }
      if (offset > tolerance) break;
      total += offset;
      months.push(nearest);
    }
    if (months.length < n || (best && best.total <= total)) continue;
    const gaps = months.slice(1).map((m, i) => m - months[i]);
    const skipped = gaps.reduce((sum, gap) => sum + gap - 1, 0);
    if (gaps.some((gap) => gap < 1 || gap > 2) || skipped > Math.floor(n / 4)) continue;
    best = { day, months, total };
  }
  return best;
}

function samePrice(a: number, b: number): boolean {
  return Math.abs(a - b) <= SAME_PRICE * Math.max(a, b);
}

function withinSpread(prices: readonly number[], spread: number): boolean {
  const mid = median(prices);
  return prices.every((p) => Math.abs(p - mid) <= spread * mid);
}

interface Series extends Cadence {
  charges: Charge[];
  variable: boolean;
  /** Index of the first charge at the current price; 0 when it never changed. */
  priceSince: number;
}

/** "02/06" at any place of a description: position and total. */
function counterOf(description: string): [number, number] | null {
  const match = /(?<![\d/])(\d{1,2})\s*(?:\/|de)\s*(\d{1,2})(?![\d/])/i.exec(description);
  return match ? [Number(match[1]), Number(match[2])] : null;
}

/** A purchase paid in instalments whose text only carries a counter: the same
 *  total every time and a growing position. A dd/mm date does not fit: its
 *  second number is the one that changes. */
function countsInstalments(charges: readonly Charge[]): boolean {
  const counters = charges.map((c) => counterOf(c.row.description));
  return counters.every((counter, i) => {
    if (!counter || counter[0] > counter[1]) return false;
    const previous = counters[i - 1];
    return !previous || (previous[1] === counter[1] && previous[0] < counter[0]);
  });
}

function seriesOf(
  charges: readonly Charge[],
  { allowVariable, maxOffset }: { allowVariable: boolean; maxOffset?: number }
): Series | null {
  const cadence = monthlyCadence(charges, maxOffset);
  if (!cadence || countsInstalments(charges)) return null;
  const n = charges.length;
  const prices = charges.map((c) => c.price);

  const steps = prices.flatMap((p, i) => (i > 0 && !samePrice(prices[i - 1], p) ? [i] : []));
  if (steps.length <= Math.floor(n / 4)) {
    const jump = steps.findLast((i) => {
      const ratio = prices[i] / prices[i - 1];
      return ratio > MAX_PRICE_STEP || ratio < 1 / MAX_PRICE_STEP;
    });
    const start = jump ?? 0;
    if (n - start >= MIN_CHARGES) {
      return {
        day: cadence.day,
        months: cadence.months.slice(start),
        charges: charges.slice(start),
        variable: false,
        priceSince: Math.max(0, (steps.at(-1) ?? start) - start),
      };
    }
  }

  const steady = n >= NEAR_STABLE.minCharges && withinSpread(prices, NEAR_STABLE.spread);
  const bill =
    allowVariable && n >= VARIABLE.minCharges && withinSpread(prices, VARIABLE.spread);
  if (!steady && !bill) return null;
  return { ...cadence, charges: [...charges], variable: true, priceSince: 0 };
}

/** The charges split where sorted prices leave a gap, each part by date. */
function splitByPrice(charges: readonly Charge[]): Charge[][] {
  const sorted = [...charges].sort((a, b) => a.price - b.price);
  const parts: Charge[][] = [];
  for (const charge of sorted) {
    const part = parts.at(-1);
    if (part && charge.price <= part.at(-1)!.price * PLAN_GAP) part.push(charge);
    else parts.push([charge]);
  }
  return parts.map((part) => part.sort((a, b) => a.day - b.day));
}

function findSeries(charges: Charge[], sharedName: boolean): Series[] {
  if (!sharedName) {
    const whole = seriesOf(charges, { allowVariable: true });
    if (whole) return [whole];
    const plans = splitByPrice(charges).flatMap(
      (part) => seriesOf(part, { allowVariable: false }) ?? []
    );
    const explained = plans.reduce((sum, plan) => sum + plan.charges.length, 0);
    if (explained >= MIN_EXPLAINED * charges.length) return plans;
  }
  const byPrice = Map.groupBy(charges, (c) => c.price);
  return [...byPrice.values()].flatMap((part) =>
    part.length >= MIN_EXACT_CHARGES
      ? (seriesOf(part, { allowVariable: false, maxOffset: 3 }) ?? [])
      : []
  );
}

/** A movement that names its instalment ("CUOTA 02/06", "3 CUOTAS"). A plain
 *  "CUOTA GIMNASIO" does not. */
function namesInstalment(description: string): boolean {
  return /\bcuotas\b|\bcuota\W*(n\W{0,2})?\d|\d\W*cuota\b/i.test(description);
}

/** The name rows group under; "" for a movement that is never a charge. */
function nameKey(row: ChargeRow): string {
  let name = normalizeDescription(row.description);
  if (row.amount > 0) name = name.replace(REFUND_WORDS, " ").replace(/\s+/g, " ").trim();
  if (NOT_A_CHARGE.test(name) || namesInstalment(row.description)) return "";
  return descriptionTokens(name).length > 0 ? name : "";
}

/** The charges that count: those a later refund of the same amount gave back
 *  only prove an arrival. */
function countedCharges(rows: readonly ChargeRow[]): Charge[] {
  const charges = rows
    .filter((row) => row.amount < 0 && !row.arrivalOnly)
    .map((row) => ({
      row,
      day: toDayNumber(row.date),
      price: Math.abs(row.originalCurrency ? (row.originalAmount ?? row.amount) : row.amount),
    }))
    .sort((a, b) => a.day - b.day || a.row.id.localeCompare(b.row.id));
  const refunded = new Set<Charge>();
  for (const refund of rows) {
    if (refund.amount <= 0 || refund.arrivalOnly) continue;
    const day = toDayNumber(refund.date);
    const charge = charges.findLast(
      (c) =>
        !refunded.has(c) &&
        c.row.amount === -refund.amount &&
        c.day <= day &&
        day - c.day <= REFUND_WINDOW_DAYS
    );
    if (charge) refunded.add(charge);
  }
  return charges.filter((c) => !refunded.has(c));
}

function roundAmount(amount: number, currency: string): number {
  return currency === "CLP" ? Math.round(amount) : Math.round(amount * 100) / 100;
}

/** "netflix com" -> "Netflix". */
function nameFrom(row: ChargeRow): string {
  if (row.label !== row.description) return row.label;
  return descriptionTokens(normalizeDescription(row.description))
    .map((token) => token[0].toUpperCase() + token.slice(1))
    .join(" ");
}

/** Where the series stands, or null when it ended. `others` are the movements
 *  with its name that belong to no series. */
function standing(
  series: Series,
  others: readonly ChargeRow[],
  today: string,
  covered: string | null
): Pick<RecurringCharge, "status" | "expectedDate"> | null {
  const dueIn = (month: number) => dayInMonth(month, series.day);
  const last = series.charges.at(-1)!;
  const arrivals = others.map((row) => toDayNumber(row.date)).filter((day) => day > last.day);
  const next = series.months.at(-1)! + 1;
  let due = next;
  while (arrivals.some((day) => Math.abs(day - dueIn(due)) <= ARRIVAL_WINDOW_DAYS)) {
    due++;
    // Something else goes by this name now (another card, unrelated purchases).
    if (due - next > MAX_UNPROVEN_CYCLES) return null;
  }

  const now = toDayNumber(today);
  const known = covered === null ? -Infinity : Math.min(now, toDayNumber(covered));
  const lateBy = (day: number, month: number) => day > dueIn(month) + MISSING_MARGIN_DAYS;
  if (lateBy(known, due + 1) || lateBy(now, due + 2)) return null;
  const expectedDate = toDate(dueIn(due));
  if (lateBy(known, due)) return { status: "missing", expectedDate };
  return { status: lateBy(now, due) ? "unknown" : "ok", expectedDate };
}

/** The recurring charges in `rows`, dearest first within each currency. */
export function detectRecurringCharges(
  rows: readonly ChargeRow[],
  { today, coverage }: { today: string; coverage: ReadonlyMap<string, Coverage> }
): RecurringCharge[] {
  const out: RecurringCharge[] = [];
  const byName = Map.groupBy(
    rows.filter((row) => row.date <= today),
    nameKey
  );
  byName.delete("");
  for (const [name, named] of byName) {
    const sharedName = descriptionTokens(name).every((token) => SHARED_NAME_WORDS.has(token));
    const groups = Map.groupBy(named, (row) => `${row.productId} ${row.currency}`);
    const found = [...groups.values()].flatMap((group) =>
      [...Map.groupBy(countedCharges(group), (c) => c.row.originalCurrency).values()].flatMap(
        (charges) => findSeries(charges, sharedName)
      )
    );
    const taken = new Set(found.flatMap((series) => series.charges.map((c) => c.row)));
    const others = named.filter((row) => row.amount < 0 && !taken.has(row));
    for (const series of found) {
      const last = series.charges.at(-1)!.row;
      const covers = coverage.get(last.productId);
      const coveredThrough = (last.scraped ? covers?.scraped : covers?.entered) ?? null;
      const state = standing(series, others, today, coveredThrough);
      if (!state) continue;
      const amounts = series.charges.map((c) => -c.row.amount);
      const recent = amounts.slice(-12);
      const monthly = roundAmount(
        series.variable ? recent.reduce((a, b) => a + b, 0) / recent.length : amounts.at(-1)!,
        last.currency
      );
      const changed = series.charges[series.priceSince];
      const before = series.charges[series.priceSince - 1];
      out.push({
        id: last.id,
        label: last.label,
        suggestedName: nameFrom(last),
        description: last.description,
        productId: last.productId,
        currency: last.currency,
        variable: series.variable,
        day: series.day,
        monthly,
        yearly: roundAmount(monthly * 12, last.currency),
        priceChange: before
          ? { percent: (changed.price / before.price - 1) * 100, since: changed.row.date }
          : null,
        ...state,
        coveredThrough,
        occurrences: series.charges
          .map(({ row }) => ({ id: row.id, date: row.date, amount: -row.amount }))
          .reverse(),
      });
    }
  }
  return out.sort(
    (a, b) =>
      a.currency.localeCompare(b.currency) || b.monthly - a.monthly || a.id.localeCompare(b.id)
  );
}

export interface BudgetItem extends ActiveWindow {
  id: string;
  name: string;
  amount: number;
}

/** `named`: the item is this charge. Otherwise only the amount is the same,
 *  so the page asks instead of claiming it. */
export interface BudgetMatch {
  id: string;
  name: string;
  named: boolean;
}

/**
 * The Presupuesto item each charge already has, by charge id. An item goes to
 * one charge at most: the best name first, then the closest amount. A partly
 * matching name also needs a similar amount. Ended items do not count.
 */
export function matchBudgetItems(
  charges: readonly (Pick<RecurringCharge, "id" | "label" | "description" | "suggestedName"> & {
    monthlyClp: number | null;
  })[],
  items: readonly BudgetItem[],
  today: string
): Map<string, BudgetMatch> {
  const tokensOf = (text: string) => descriptionTokens(normalizeDescription(text));
  const pairs = charges.flatMap((charge) => {
    const names = [charge.label, charge.description, charge.suggestedName].map(tokensOf);
    return items
      .filter((item) => fixedExpenseStatus(item, today) !== "ended")
      .map((item) => {
        const itemTokens = tokensOf(item.name);
        const similarity = Math.max(...names.map((name) => tokenSimilarity(itemTokens, name)));
        const clp = charge.monthlyClp;
        const apart =
          clp && item.amount > 0 ? Math.max(clp / item.amount, item.amount / clp) : Infinity;
        const named = similarity === 1 || (similarity > 0.5 && (clp === null || apart <= 2));
        return { charge, item, similarity: named ? similarity : 0, apart, named };
      })
      .filter((pair) => pair.named || pair.apart === 1);
  });
  pairs.sort((a, b) => b.similarity - a.similarity || a.apart - b.apart);
  const matches = new Map<string, BudgetMatch>();
  const used = new Set<string>();
  for (const { charge, item, named } of pairs) {
    if (matches.has(charge.id) || used.has(item.id)) continue;
    matches.set(charge.id, { id: item.id, name: item.name, named });
    used.add(item.id);
  }
  return matches;
}
