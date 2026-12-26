// What moved net worth between two dates, product by product: the breakdown
// behind /api/wealth/changes. It walks the same days and values each product
// with the same function as the series in lib/wealth, so its rows always add
// up to the chart's difference. Pure (no db); the route loads the rows.

import { KIND_INFO, type ProductKind } from "@chanchito/product-model";
import { formatLocalDate } from "./monitors/dates";
import { STALE_AFTER_HOURS } from "./monitors/overview";
import { owedInCurrency, reportedDebt } from "./networth";
import { ratesFor, toClp, type RateBook } from "./rates";
import {
  asObservation,
  computedDays,
  lastLegacyDateOf,
  productClp,
  wealthTotals,
  type LegacyWealthRow,
  type ObservedProducts,
  type ProductObservation,
  type WealthSnapshotRow,
} from "./wealth";

/** What a row says about its product, beyond its observations. */
export type WealthProduct = {
  id: string;
  /** Display name. */
  name: string;
  slug: string;
  institutionName: string;
  institutionSlug: string;
  isActive: boolean;
  /** Last time a scrape confirmed the balance, changed or not. */
  balanceAsOf: Date | null;
};

/**
 * Why a row's amount is what it is:
 * - `changed` / `unchanged`: observed on both dates;
 * - `started`: first observed inside the period, so its whole value enters the
 *   total without being a gain or a loss;
 * - `debt_reported` / `debt_unreported`: a liability whose debt the
 *   institution only reported on one of the dates (the series counts an
 *   unreported debt as 0), so nothing was necessarily borrowed or paid.
 */
export type WealthChangeStatus =
  | "changed"
  | "unchanged"
  | "started"
  | "debt_reported"
  | "debt_unreported";

export type WealthChangeRow = {
  productId: string;
  name: string;
  slug: string;
  institutionName: string;
  institutionSlug: string;
  kind: ProductKind;
  currency: string;
  role: "asset" | "liability";
  status: WealthChangeStatus;
  /** Effect on net worth in whole CLP: positive raised it. */
  change: number;
  /** Value (or amount owed) on each date in CLP; null before the product's
   *  first observation. */
  from: number | null;
  to: number | null;
  /** Whether the end date's observation says how much is owed (assets always
   *  do); when it does not, the debt counts as 0. */
  reported: boolean;
  /** Day and CLP value of the first balance recorded inside the period, for
   *  `started` and `debt_reported`: that much is neither a gain nor a loss,
   *  what came after it is a real movement. */
  startedOn: string | null;
  startedWith: number | null;
  /** How much of `change` the institution's own figures attribute to
   *  contributions and to returns; they add up to `change`. Null when the
   *  data cannot tell them apart (see `netContributions`). */
  split: { contributions: number; returns: number } | null;
  /** Inactive now, and never checked after the period's end. When it was
   *  deactivated is not stored. */
  inactive: boolean;
  /** Last day the balance was checked, when the product is inactive or that
   *  day is well before the period's end: later days repeat that balance. */
  lastCheckedOn: string | null;
  /** False when no rate converts its currency, so it counts as 0. */
  convertible: boolean;
};

export type WealthTotalsPoint = {
  date: string;
  patrimonio: number;
  deuda: number;
  ahorro: number;
};

export type WealthChanges = {
  /** The series points compared: the latest on or before each asked date. */
  from: WealthTotalsPoint;
  to: WealthTotalsPoint;
  /** Net worth difference (`to.ahorro - from.ahorro`), the sum of `rows`. */
  change: number;
  /** First date a breakdown can start from. */
  supportedFrom: string;
  /** Largest effect first. */
  rows: WealthChangeRow[];
};

/** Why there is no breakdown for the asked dates. */
export type WealthChangesRefusal = {
  /** `no_history`: no product was ever observed. `legacy_totals`: earlier
   *  dates only have hand-entered totals. `before_first_record`: nothing was
   *  recorded that early. */
  reason: "no_history" | "legacy_totals" | "before_first_record";
  supportedFrom: string | null;
};

const DAY_MS = 24 * 60 * 60 * 1000;
const STALE_AFTER_DAYS = STALE_AFTER_HOURS / 24;

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);
}

/**
 * Whole-peso parts that add up exactly to `total`, each less than one peso
 * away from its exact amount. `total` is a difference of rounded sums, so
 * rounding every part on its own could miss it by a few pesos. Amounts that
 * are already whole never move.
 */
export function apportion(amounts: number[], total: number): number[] {
  const parts = amounts.map((amount) => {
    const nearest = Math.round(amount);
    // Float noise from summing and converting is not a fraction of a peso.
    const exact = Math.abs(amount - nearest) < 1e-6 ? nearest : amount;
    return { whole: Math.floor(exact), fraction: exact - Math.floor(exact) };
  });
  const byFraction = parts
    .map((part, index) => ({ ...part, index }))
    .filter((part) => part.fraction > 0)
    .sort((a, b) => b.fraction - a.fraction);
  const result = parts.map((part) => part.whole);
  // With no fraction to absorb it, a leftover (float noise on a half peso)
  // goes to the largest amount rather than breaking the sum.
  const takers =
    byFraction.length > 0
      ? byFraction.map((part) => part.index)
      : amounts
          .map((amount, index) => ({ size: Math.abs(amount), index }))
          .sort((a, b) => b.size - a.size)
          .map((part) => part.index);
  let left = total - result.reduce((sum, part) => sum + part, 0);
  for (let i = 0; left !== 0 && takers.length > 0; i = (i + 1) % takers.length) {
    result[takers[i]] += Math.sign(left);
    left -= Math.sign(left);
  }
  return result;
}

/**
 * Institutions whose `deposited` on an `investment` is known to be net of the
 * amounts withdrawn. BanChile's "Lo que he invertido" may instead be the cost
 * of what is left, and then a withdrawal and a larger deposit between two
 * scrapes would read as a return, so a source stays out until it is known.
 */
const NET_DEPOSIT_INSTITUTIONS: ReadonlySet<string> = new Set(["fintual"]);

/** How far the price paid per share may fall outside the prices observed
 *  around it before the shares must have come from somewhere else. */
const PRICE_TOLERANCE = 0.1;

/** Whether `money` can be what buying or selling `units` cost, given the
 *  share prices of the observations before and after. */
function isPlausibleTrade(money: number, units: number, prices: number[]) {
  const paid = money / units;
  return (
    prices.length > 0 &&
    paid >= Math.min(...prices) * (1 - PRICE_TOLERANCE) &&
    paid <= Math.max(...prices) * (1 + PRICE_TOLERANCE)
  );
}

/** What an investment observation says about contributions, or null when it
 *  lacks a figure or its own figures do not add up. */
function contributionFigures(
  row: WealthSnapshotRow
): { deposited: number; units: number | null; price: number | null } | null {
  const metrics = row.metrics;
  if (!("kind" in metrics)) return null;
  if (metrics.kind !== "investment" && metrics.kind !== "stock") return null;
  const { deposited, profit } = metrics;
  if (typeof deposited !== "number" || typeof profit !== "number") return null;
  if (metrics.kind === "investment") {
    if (!NET_DEPOSIT_INSTITUTIONS.has(row.slug)) return null;
    // A new goal can report its deposit before it has a value.
    if (Number(row.balance) === 0 && deposited > 0) return null;
  }
  // Each figure may be rounded on its own to the currency's minor unit.
  const tolerance = row.currency === "CLP" ? 2 : 0.02;
  if (Math.abs(Number(row.balance) - deposited - profit) > tolerance) return null;
  const units =
    metrics.kind === "stock" && typeof metrics.units === "number"
      ? metrics.units
      : null;
  const price = units ? Number(row.balance) / units : null;
  return { deposited, units, price };
}

/**
 * Net contributions over consecutive observations of one investment, in its
 * currency, or null when they cannot be told apart from returns. Reading a
 * deposit as a return would be worse than saying nothing, so every
 * observation must report `deposited` and a matching `profit`, and:
 *
 * - `investment`: only from NET_DEPOSIT_INSTITUTIONS, and `deposited` must
 *   never go down, so a withdrawal is never split either.
 * - `stock`: `deposited` is purchases minus sales, so it may go down, but
 *   units and money must move together and at a believable price. Shares that
 *   arrive or leave without a purchase or sale (a transfer, a merger) would
 *   read as a return.
 */
export function netContributions(rows: WealthSnapshotRow[]): number | null {
  const figures = rows.map(contributionFigures);
  for (let i = 0; i < figures.length; i++) {
    const current = figures[i];
    if (current === null) return null;
    if (rows[i].kind === "stock" && current.units === null) return null;
    const previous = i > 0 ? figures[i - 1] : null;
    if (previous === null) continue;
    const money = current.deposited - previous.deposited;
    if (rows[i].kind === "stock") {
      const units = current.units! - previous.units!;
      const moved = Math.abs(units) < 1e-9 ? 0 : Math.sign(units);
      const paid = Math.abs(money) < 0.005 ? 0 : Math.sign(money);
      if (moved !== paid) return null;
      const prices = [previous.price, current.price].filter((p) => p !== null);
      if (moved !== 0 && !isPlausibleTrade(money, units, prices)) return null;
    } else if (money < 0) {
      return null;
    }
  }
  const first = figures[0];
  const last = figures[figures.length - 1];
  return first && last ? last.deposited - first.deposited : null;
}

/** Whether a product's debt is known on a date (assets always are). */
function isReported(p: ProductObservation): boolean {
  return (
    KIND_INFO[p.kind].role !== "liability" ||
    reportedDebt(p.kind, p.balance, p.metrics) !== null
  );
}

function statusOf(
  before: ProductObservation | undefined,
  after: ProductObservation,
  change: number
): WealthChangeStatus {
  if (!before) return "started";
  if (!isReported(before) && isReported(after)) return "debt_reported";
  if (isReported(before) && !isReported(after)) return "debt_unreported";
  return change === 0 ? "unchanged" : "changed";
}

const RECORDED_ON_BOTH: ReadonlySet<WealthChangeStatus> = new Set([
  "changed",
  "unchanged",
]);

/** A product's value, or what it owes, in CLP as the series counts it. */
function clpValue(
  productId: string,
  p: ProductObservation,
  book: RateBook
): number {
  const { asset, debt } = productClp(productId, p, book);
  return (KIND_INFO[p.kind].role === "asset" ? asset : debt) ?? 0;
}

/** The products' value on a point, keyed like the series counts them. */
type Day = { date: string; products: ObservedProducts };

/**
 * The breakdown between two dates (YYYY-MM-DD, `from` before `to`). Each date
 * reads the latest computed point on or before it, which is the value the
 * chart holds until the next one. Dates before the first computed point are
 * refused: legacy totals have no products behind them.
 *
 * Both dates are valued at current rates, like the series, so a currency
 * moving against the peso shows nowhere.
 */
export function buildWealthChanges(
  legacy: LegacyWealthRow[],
  snapshots: WealthSnapshotRow[],
  products: WealthProduct[],
  book: RateBook,
  period: { from: string; to: string }
):
  | { ok: true; changes: WealthChanges }
  | { ok: false; refusal: WealthChangesRefusal } {
  const lastLegacyDate = lastLegacyDateOf(legacy);
  let supportedFrom: string | null = null;
  let start: Day | null = null;
  let end: Day | null = null;
  for (const { date, products: observed } of computedDays(
    snapshots,
    lastLegacyDate
  )) {
    supportedFrom ??= date;
    if (date > period.to) break;
    // The generator reuses its map: copy the days that may be compared.
    if (date <= period.from) start = { date, products: new Map(observed) };
    end = { date, products: new Map(observed) };
  }

  if (supportedFrom === null) {
    return { ok: false, refusal: { reason: "no_history", supportedFrom } };
  }
  if (start === null || end === null) {
    return {
      ok: false,
      refusal: {
        reason: lastLegacyDate ? "legacy_totals" : "before_first_record",
        supportedFrom,
      },
    };
  }

  return {
    ok: true,
    changes: compareDays(start, end, snapshots, products, book, supportedFrom),
  };
}

function totalsPoint(day: Day, book: RateBook): WealthTotalsPoint {
  const { patrimonio, deuda } = wealthTotals(day.products, book);
  return { date: day.date, patrimonio, deuda, ahorro: patrimonio - deuda };
}

function compareDays(
  start: Day,
  end: Day,
  snapshots: WealthSnapshotRow[],
  products: WealthProduct[],
  book: RateBook,
  supportedFrom: string
): WealthChanges {
  const from = totalsPoint(start, book);
  const to = totalsPoint(end, book);
  const info = new Map(products.map((product) => [product.id, product]));

  const history = new Map<string, WealthSnapshotRow[]>();
  for (const row of snapshots) {
    if (!history.has(row.productId)) history.set(row.productId, []);
    history.get(row.productId)!.push(row);
  }
  for (const rows of history.values()) {
    rows.sort((a, b) => a.asOf.getTime() - b.asOf.getTime());
  }

  // Every product seen by the start is still there at the end.
  const entries = [...end.products]
    .filter(([, after]) => KIND_INFO[after.kind].role !== "none")
    .map(([productId, after]) => {
      const role = KIND_INFO[after.kind].role as "asset" | "liability";
      const before = start.products.get(productId);
      return {
        productId,
        role,
        before,
        after,
        fromClp: before ? clpValue(productId, before, book) : null,
        toClp: clpValue(productId, after, book),
      };
    });

  // Patrimonio and deuda are rounded separately in the series, so each side
  // is apportioned against its own difference.
  const changes = new Map<string, number>();
  for (const [role, total] of [
    ["asset", to.patrimonio - from.patrimonio],
    ["liability", to.deuda - from.deuda],
  ] as const) {
    const side = entries.filter((entry) => entry.role === role);
    const parts = apportion(
      side.map((entry) => entry.toClp - (entry.fromClp ?? 0)),
      total
    );
    side.forEach((entry, i) => {
      // `0 -` keeps an unchanged debt at 0 instead of -0.
      changes.set(entry.productId, role === "asset" ? parts[i] : 0 - parts[i]);
    });
  }

  const rows = entries.map((entry): WealthChangeRow => {
    const { productId, role, before, after, fromClp, toClp: toValue } = entry;
    const product = info.get(productId);
    const change = changes.get(productId)!;
    const status = statusOf(before, after, change);
    const observations = history.get(productId) ?? [];
    const rates = ratesFor(book, { productId, institutionSlug: after.slug });

    const holds = (p: ProductObservation) =>
      role === "asset"
        ? p.balance !== 0
        : owedInCurrency(p.kind, p.balance, p.metrics) !== 0;
    const convertible =
      toClp(after.currency, 1, rates) !== null ||
      !(holds(after) || (before !== undefined && holds(before)));

    let split: WealthChangeRow["split"] = null;
    if (before && RECORDED_ON_BOTH.has(status)) {
      const contributed = netContributions(
        observations.filter(
          (row) => row.asOf >= before.asOf && row.asOf <= after.asOf
        )
      );
      const contributedClp =
        contributed === null ? null : toClp(after.currency, contributed, rates);
      if (contributedClp !== null) {
        const returned =
          Number(after.balance) - Number(before.balance) - contributed!;
        // `change` may be rounded the other way: with nothing returned, that
        // peso is not a return.
        const contributions =
          Math.abs(returned) < 0.005 ? change : Math.round(contributedClp);
        const returns = change - contributions;
        // A deposit and a loss that cancel out are still worth telling.
        if (contributions !== 0 || returns !== 0) {
          split = { contributions, returns };
        }
      }
    }

    const firstReported =
      status === "started" || status === "debt_reported"
        ? observations.find(
            (row) =>
              row.asOf <= after.asOf &&
              (!before || row.asOf > before.asOf) &&
              isReported(asObservation(row))
          )
        : undefined;

    // A balance is only re-stored when it changes: `balanceAsOf` is what says
    // it was still being read.
    const checkedAt =
      product?.balanceAsOf && product.balanceAsOf > after.asOf
        ? product.balanceAsOf
        : after.asOf;
    const checkedOn = formatLocalDate(checkedAt);
    const inactive = product?.isActive === false && checkedOn <= end.date;
    const stale = daysBetween(checkedOn, end.date) > STALE_AFTER_DAYS;

    return {
      productId,
      name: product?.name ?? KIND_INFO[after.kind].labelEs,
      slug: product?.slug ?? "",
      institutionName: product?.institutionName ?? after.slug,
      institutionSlug: product?.institutionSlug ?? after.slug,
      kind: after.kind,
      currency: after.currency,
      role,
      status,
      change,
      from: fromClp === null ? null : Math.round(fromClp),
      to: Math.round(toValue),
      reported: isReported(after),
      startedOn:
        status === "started"
          ? formatLocalDate(observations[0].asOf)
          : firstReported
            ? formatLocalDate(firstReported.asOf)
            : null,
      startedWith: firstReported
        ? Math.round(clpValue(productId, asObservation(firstReported), book))
        : null,
      split,
      inactive,
      lastCheckedOn: inactive || stale ? checkedOn : null,
      convertible,
    };
  });

  rows.sort(
    (a, b) =>
      Math.abs(b.change) - Math.abs(a.change) ||
      a.name.localeCompare(b.name, "es") ||
      a.productId.localeCompare(b.productId)
  );

  return { from, to, change: to.ahorro - from.ahorro, supportedFrom, rows };
}
