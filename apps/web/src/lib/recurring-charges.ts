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
/** Without a steady price the day has to be steadier: a monthly supermarket
 *  trip moves more than this around payday. */
const VARIABLE_MAX_OFFSET = 2;
/** Amounts further apart than this are separate plans of one merchant. */
const PLAN_GAP = 1.15;
/** Share of a merchant's charges its plans must explain together. */
const MIN_EXPLAINED = 0.8;
/** Same-amount charges needed when the rest of the group is unrelated. */
const MIN_EXACT_CHARGES = 4;
const REFUND_WINDOW_DAYS = 60;
/** Data older than this is months behind. */
const STALE_DAYS = 60;
/** Days around the expected one in which any movement with the same name still
 *  says the charge may have arrived. */
const ARRIVAL_WINDOW = { before: 4, after: 10 };
/** Cycles in a row such movements, or days nobody read, may stand in for the
 *  charge itself. */
const MAX_UNPROVEN_CYCLES = 2;

/** Gateways and movement words: a name made only of these is shared by
 *  unrelated merchants. */
const SHARED_NAME_WORDS = new Set(
  (
    "mercado mercadopago merpago webpay transbank flow khipu payu paypal sumup getnet haulmer " +
    "klap dlocal ebanx stripe kushki redelcom compraqui " +
    "transferencia transf traspaso tercero terceros un otro otros banco bancos cuenta cuentas " +
    "compras nacional internacional comercio web internet online aprobada tarjeta debito credito " +
    "automatico servicio servicios pagos cargos plus one click oneclick " +
    // Places a card statement adds after the name.
    "chile chl santiago providencia condes vitacura nunoa maipu florida huechuraba " +
    "valparaiso vina mar concepcion antofagasta serena temuco rancagua region metropolitana"
  ).split(" ")
);

/** Cash withdrawals and card or credit line payments: regular, but not a
 *  charge. */
const NOT_A_CHARGE =
  /\b(giro|giros|cajero|cajeros|atm)\b|\bpago ((en|de|la|del|linea|automatico) ){0,3}(tarjeta|linea( de)? credito)\b|\b(avance|retiro)( en| de)? efectivo\b/;

const REFUND_WORDS =
  /\b(devolucion|reembolso|reversa|reverso|anulacion|anulada|refund|abono|nota( de)? credito)\b/g;

/** Shops, restaurants, pharmacies and fuel (ISO 18245), but not the 596x codes
 *  of subscriptions and insurance sold at a distance, nor the 581x codes of
 *  digital goods. */
const RETAIL_MCC = /^5(?!96|81[5-8])[2-9]\d\d$/;
/** The same shops by name, for a source that reports no code. */
const RETAIL_NAME =
  /\b(super|supermercados?|hiper|hipermercados?|minimarket|almacen|farmacias?|restaurante?|panaderia|cafeteria|lider|jumbo|tottus|unimarc|acuenta|santa isabel|cruz verde|salcobrand|ahumada|copec|shell|petrobras|aramco)\b/;

/** What bills by use or by index: telecom (but not 4829, wire transfers),
 *  tolls, utilities, insurance, rent and schools, by code or by name. An amount
 *  that moves a lot needs it, or any monthly habit at one shop would pass. */
const BILL_MCC = /^(4784|48(?!29)[1-9]\d|4900|5960|6300|6513|82\d\d)$/;
const BILL_NAME =
  /\b(luz|electric\w*|energia|gas|aguas?|sanitari\w*|calefaccion|telefon\w*|telecom\w*|movil|celular|internet|fibra|cable|seguros?|isapre|salud|colegio|jardin|universidad|arriendo|condominio|gastos? comun(es)?|autopistas?|tag|enel|cge|chilquinta|saesa|frontel|essbio|esval|metrogas|lipigas|abastible|gasco|entel|movistar|wom|claro|vtr|gtd)\b/;

function isBill(row: ChargeRow): boolean {
  return (
    (row.mcc ? BILL_MCC.test(row.mcc) : false) ||
    BILL_NAME.test(normalizeDescription(row.description))
  );
}

function isRetail(row: ChargeRow): boolean {
  return row.mcc
    ? RETAIL_MCC.test(row.mcc)
    : RETAIL_NAME.test(normalizeDescription(row.description));
}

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
  /** The merchant's category code, when known. */
  mcc?: string | null;
  /** Read by a scraper, not typed in or imported from a file. */
  scraped: boolean;
  /** Proves that something arrived but is no evidence of a series: a pending
   *  movement, an internal transfer, or a row the user deleted. */
  arrivalOnly: boolean;
}

/** Days read without a hole, both ends included. */
export interface Stretch {
  from: string;
  to: string;
}

/** The days each source of a product's movements is known to cover, oldest
 *  first; empty when unknown. */
export interface Coverage {
  scraped: readonly Stretch[];
  entered: readonly Stretch[];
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
 *  data does not cover those days. `stale`: that has lasted for months, so
 *  nothing can be said about it. */
export type RecurringStatus = "ok" | "missing" | "unknown" | "stale";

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

/** What the merchant charged, in its own currency when known. */
function priceOf(row: ChargeRow): number {
  return Math.abs(row.originalCurrency ? (row.originalAmount ?? row.amount) : row.amount);
}

interface Series extends Cadence {
  charges: Charge[];
  variable: boolean;
  /** Index of the first charge at the current price; 0 when it never changed. */
  priceSince: number;
}

/** "02/06" at any place of a description: position and total. */
function counterOf(description: string): [number, number] | null {
  const match = /(?<![\d/])(\d{1,3})\s*(?:\/|de)\s*(\d{1,3})(?![\d/])/i.exec(description);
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

  if (charges.some((c) => isRetail(c.row))) return null;
  const steady = n >= NEAR_STABLE.minCharges && withinSpread(prices, NEAR_STABLE.spread);
  const bill =
    allowVariable &&
    n >= VARIABLE.minCharges &&
    withinSpread(prices, VARIABLE.spread) &&
    charges.every((c) => isBill(c.row));
  const steadyDay = steady || bill ? monthlyCadence(charges, VARIABLE_MAX_OFFSET) : null;
  if (!steadyDay) return null;
  return { ...steadyDay, charges: [...charges], variable: true, priceSince: 0 };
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
  return /\bcuotas\b|\bcuota\W*(n(ro|um|umero)?\W{0,2})?\d|\d\W*cuota\b/i.test(description);
}

/** The name rows group under; "" for a movement that is never a charge. */
function nameKey(row: ChargeRow): string {
  const name = normalizeDescription(row.description);
  if (NOT_A_CHARGE.test(name) || namesInstalment(row.description)) return "";
  return descriptionTokens(name).length > 0 ? name : "";
}

/** What a refund and its charge share: their meaningful words, product and
 *  currency ("DEVOLUCION DE STREAMING" gives back "STREAMING"). */
function refundKey(row: ChargeRow): string {
  const name = normalizeDescription(row.description).replace(REFUND_WORDS, " ");
  return [row.productId, row.currency, ...descriptionTokens(name).sort()].join(" ");
}

function givesBack(refund: ChargeRow, charge: ChargeRow): boolean {
  if (charge.amount === -refund.amount) return true;
  // Billed in pesos at another rate, but the same dollars.
  return (
    charge.originalCurrency !== null &&
    charge.originalCurrency === refund.originalCurrency &&
    charge.originalAmount !== null &&
    refund.originalAmount !== null &&
    Math.abs(charge.originalAmount) === Math.abs(refund.originalAmount)
  );
}

/** The charges that count: those a later refund of the same amount gave back
 *  only prove an arrival. */
function countedCharges(rows: readonly ChargeRow[], refunds: readonly ChargeRow[]): Charge[] {
  const charges = rows
    .filter((row) => !row.arrivalOnly)
    .map((row) => ({
      row,
      day: toDayNumber(row.date),
      price: priceOf(row),
    }))
    .sort((a, b) => a.day - b.day || a.row.id.localeCompare(b.row.id));
  const refunded = new Set<Charge>();
  for (const refund of refunds) {
    const day = toDayNumber(refund.date);
    const charge = charges.findLast(
      (c) =>
        !refunded.has(c) &&
        givesBack(refund, c.row) &&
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

/** The same word, or one cut short or glued to a prefix ("dlstreaming"). */
function sameWord(a: string, b: string): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return a === b || (short.length >= 4 && (long.startsWith(short) || long.endsWith(short)));
}

/** Whether a movement is probably the series' next charge under a longer or
 *  shorter text (a city added, a name cut): same product, about the same price,
 *  and one name holds every word of the other. */
function isRenamed(row: ChargeRow, series: Series): boolean {
  const last = series.charges.at(-1)!;
  if (
    row.productId !== last.row.productId ||
    row.currency !== last.row.currency ||
    row.date <= last.row.date
  ) {
    return false;
  }
  // Only one of the two texts may come with the merchant's own currency.
  const price =
    row.originalCurrency === last.row.originalCurrency
      ? priceOf
      : (charge: ChargeRow) => Math.abs(charge.amount);
  const close = series.variable
    ? withinSpread([...series.charges.map((c) => price(c.row)), price(row)], VARIABLE.spread)
    : samePrice(price(row), price(last.row));
  if (!close) return false;
  const [short, long] = [row, last.row]
    .map((r) => descriptionTokens(nameKey(r)))
    .sort((a, b) => a.length - b.length);
  return (
    short.every((token) => long.some((other) => sameWord(token, other))) &&
    short.some((token) => !SHARED_NAME_WORDS.has(token))
  );
}

/** Where the series stands, or null when it ended. `others` are the movements
 *  that may be its charge and belong to no series; `otherStretches` are the
 *  days its product's other source read. */
function standing(
  series: Series,
  others: readonly ChargeRow[],
  today: string,
  stretches: readonly Stretch[],
  otherStretches: readonly Stretch[]
): Pick<RecurringCharge, "status" | "expectedDate"> | null {
  const now = toDayNumber(today);
  const dueIn = (month: number) => dayInMonth(month, series.day);
  const last = series.charges.at(-1)!;
  const arrivals = others.map((row) => toDayNumber(row.date)).filter((day) => day > last.day);
  const arrived = (month: number) =>
    dueIn(month) <= now &&
    arrivals.some(
      (day) =>
        day >= dueIn(month) - ARRIVAL_WINDOW.before && day <= dueIn(month) + ARRIVAL_WINDOW.after
    );
  const late = (month: number) => now > dueIn(month) + MISSING_MARGIN_DAYS;
  /** Every day the charge could have come on was read. */
  const covered = (month: number, by = stretches) =>
    late(month) &&
    by.some(
      ({ from, to }) =>
        toDayNumber(from) <= dueIn(month) - ARRIVAL_WINDOW.before &&
        toDayNumber(to) > dueIn(month) + MISSING_MARGIN_DAYS
    );
  /** Nobody read those days, but later ones were: judge the later month. */
  const unread = (month: number) =>
    !covered(month) && [1, 2, 3].some((ahead) => covered(month + ahead));

  const next = series.months.at(-1)! + 1;
  let due = next;
  while (arrived(due) || unread(due)) {
    due++;
    // Something else goes by this name now (another card, unrelated purchases).
    if (due - next > MAX_UNPROVEN_CYCLES) return null;
  }

  const expectedDate = toDate(dueIn(due));
  if (late(due + 2)) {
    // Months late. With recent data it ended; else nobody knows.
    const lastRead = stretches.at(-1)?.to;
    let ended = lastRead !== undefined && now - toDayNumber(lastRead) <= STALE_DAYS;
    // The product's other source can also have read a month without it.
    for (let month = due; !ended && late(month); month++) ended = covered(month, otherStretches);
    return ended ? null : { status: "stale", expectedDate };
  }
  if (covered(due)) return covered(due + 1) ? null : { status: "missing", expectedDate };
  return { status: late(due) ? "unknown" : "ok", expectedDate };
}

/** The recurring charges in `rows`, dearest first within each currency. */
export function detectRecurringCharges(
  rows: readonly ChargeRow[],
  { today, coverage }: { today: string; coverage: ReadonlyMap<string, Coverage> }
): RecurringCharge[] {
  const out: RecurringCharge[] = [];
  const past = rows.filter((row) => row.date <= today);
  const refunds = Map.groupBy(
    past.filter((row) => row.amount > 0 && !row.arrivalOnly),
    refundKey
  );
  const byName = Map.groupBy(
    past.filter((row) => row.amount < 0),
    nameKey
  );
  byName.delete("");
  const detected = [...byName].map(([name, named]) => {
    const sharedName = descriptionTokens(name).every((token) => SHARED_NAME_WORDS.has(token));
    const groups = Map.groupBy(named, (row) => `${row.productId} ${row.currency}`);
    const found = [...groups.values()].flatMap((group) =>
      [
        ...Map.groupBy(
          countedCharges(group, refunds.get(refundKey(group[0])) ?? []),
          (c) => c.row.originalCurrency
        ).values(),
      ].flatMap((charges) => findSeries(charges, sharedName))
    );
    return { named: new Set(named), found };
  });
  const taken = new Set(
    detected.flatMap(({ found }) => found.flatMap((series) => series.charges.map((c) => c.row)))
  );
  const free = [...byName.values()].flat().filter((row) => !taken.has(row));
  for (const { named, found } of detected) {
    for (const series of found) {
      const last = series.charges.at(-1)!.row;
      const { scraped, entered } = coverage.get(last.productId) ?? { scraped: [], entered: [] };
      const [stretches, otherStretches] = last.scraped ? [scraped, entered] : [entered, scraped];
      const others = free.filter((row) => named.has(row) || isRenamed(row, series));
      const state = standing(series, others, today, stretches, otherStretches);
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
        coveredThrough: stretches.at(-1)?.to ?? null,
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
  // "TV" or "3M" leave no token: the same text is the same name.
  const plain = (text: string) =>
    text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
  const pairs = charges.flatMap((charge) => {
    const texts = [charge.label, charge.description, charge.suggestedName];
    const names = texts.map(tokensOf);
    return items
      .filter((item) => fixedExpenseStatus(item, today) !== "ended")
      .map((item) => {
        const itemTokens = tokensOf(item.name);
        const similarity = texts.some((text) => plain(text) === plain(item.name))
          ? 1
          : Math.max(...names.map((name) => tokenSimilarity(itemTokens, name)));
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
