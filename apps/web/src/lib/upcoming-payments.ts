// Inicio's "Próximos pagos": which credit cards have a statement to pay, when
// it is due and what is still owed. Pure. Every figure comes from
// summarizeBilling (lib/card-billing), the same summary the card's own page
// shows; this file only decides what a card says in the list and its order.
//
// Amounts stay in each card's currency and are never added up.

import {
  billedDebtState,
  daysBetween,
  isMinimumPaid,
  isPaymentOverdue,
  olderStatementDate,
  type BillingDate,
  type CardBillingSummary,
} from "@/lib/card-billing";
import { isStale } from "@/lib/monitors/overview";
import { santiagoDay } from "@/lib/rates";

export type UpcomingPaymentStatus =
  | "pending"
  /** Still owed, but the payments cover the statement's minimum. */
  | "minimum_paid"
  | "overdue"
  | "paid"
  /** The amount is not known; see `unknown`. */
  | "unknown";

/** Why a card's amount is not known. */
export type UnknownAmount =
  /** The last good reading is over STALE_AFTER_HOURS old, so a later payment
   *  may be missing. `readOn` is its Santiago day; null when never read. */
  | { reason: "stale"; readOn: string | null }
  /** A statement closed that has not been read. `closedOn` is its closing;
   *  null when the statement that was read has no date. */
  | { reason: "statement_missing"; closedOn: string | null }
  /** The last reading brought no billed amount: the bank does not report it,
   *  or that part of the run failed. */
  | { reason: "not_reported" };

/** What identifies a card in the list. */
export interface PaymentCard {
  productId: string;
  institutionSlug: string;
  institutionName: string;
  productSlug: string;
  name: string;
  last4: string | null;
  currency: string;
}

export interface UpcomingPayment extends PaymentCard {
  status: UpcomingPaymentStatus;
  /** Null when neither the statement nor the card's due day says. */
  dueDate: BillingDate | null;
  /** Santiago calendar days to `dueDate`; negative once it passed. */
  daysUntilDue: number | null;
  /** Still owed, in the card's currency; null when paid or unknown. */
  amount: number | null;
  /** The payment state comes from the movements read since the closing, not
   *  from a figure the bank reported. */
  estimated: boolean;
  /** The statement's minimum payment while it is not covered yet. */
  minimumPayment: number | null;
  /** The part of a foreign-currency statement the bank moved to the peso
   *  statement, while something is owed; as the card's page, `amount` does not
   *  subtract it. */
  transferredToLocalCurrency: number | null;
  /** Set only when `status` is "unknown". */
  unknown: UnknownAmount | null;
}

export interface UpcomingPaymentsResponse {
  /** The Santiago day the list is computed for. */
  asOf: string;
  payments: UpcomingPayment[];
}

/**
 * What a card says in the list, or null when it has nothing to say: its last
 * statement billed nothing, it was paid and its due date passed (or is
 * unknown), or it does not report billed amounts and has no due date ahead.
 *
 * `readAt` is when a scraper last confirmed the card's balance and statement
 * figures (not its movements). An old reading gives "unknown" rather than an
 * amount, or a "paid", that may be out of date. `reportedBefore` says a recent
 * reading did bring a billed amount: a run that misses the statement erases it,
 * and the card must not drop out of the list for that.
 */
export function toUpcomingPayment(
  card: PaymentCard,
  summary: CardBillingSummary,
  {
    readAt,
    reportedBefore,
    now,
  }: { readAt: Date | null; reportedBefore: boolean; now: Date }
): UpcomingPayment | null {
  const { asOf, cycle, statement } = summary;
  const dueDate = cycle?.dueDate ?? null;
  const daysUntilDue = dueDate ? daysBetween(asOf, dueDate.date) : null;
  const ahead = daysUntilDue != null && daysUntilDue >= 0;
  const debt = billedDebtState(summary);

  if (debt === "none") return null;
  if (debt === "paid" && !ahead) return null;

  const base = { ...card, dueDate, daysUntilDue };
  const unknown = (reason: UnknownAmount): UpcomingPayment => ({
    ...base,
    status: "unknown",
    amount: null,
    estimated: false,
    minimumPayment: null,
    transferredToLocalCurrency: null,
    unknown: reason,
  });

  const reported = statement.billedAmount != null;
  if (!reported && !reportedBefore && !ahead) return null;
  if (!readAt || isStale(readAt.toISOString(), now)) {
    return unknown({
      reason: "stale",
      readOn: readAt ? santiagoDay(readAt) : null,
    });
  }
  if (!reported) return unknown({ reason: "not_reported" });
  if (debt === "unknown") {
    return unknown({
      reason: "statement_missing",
      closedOn: olderStatementDate(summary)
        ? (cycle?.lastClosing.date ?? null)
        : null,
    });
  }

  const estimated = summary.billedPendingEstimated || !summary.complete;
  if (debt === "paid") {
    return {
      ...base,
      status: "paid",
      amount: null,
      estimated,
      minimumPayment: null,
      transferredToLocalCurrency: null,
      unknown: null,
    };
  }
  const minimumPaid = isMinimumPaid(summary);
  return {
    ...base,
    status: minimumPaid
      ? "minimum_paid"
      : isPaymentOverdue(summary)
        ? "overdue"
        : "pending",
    amount: summary.billedPending,
    estimated,
    minimumPayment:
      !minimumPaid && (statement.minimumPayment ?? 0) > 0
        ? statement.minimumPayment
        : null,
    transferredToLocalCurrency: statement.transferredToLocalCurrency || null,
    unknown: null,
  };
}

/** Earliest due date first, cards without one last; ties by institution, name
 *  and currency so the order is the same on every load. */
export function sortUpcomingPayments(
  payments: readonly UpcomingPayment[]
): UpcomingPayment[] {
  const text = (p: UpcomingPayment) =>
    [p.institutionName, p.name, p.currency, p.productId].join("\u0000");
  return [...payments].sort((a, b) => {
    const dueA = a.dueDate?.date ?? "9999-12-31";
    const dueB = b.dueDate?.date ?? "9999-12-31";
    if (dueA !== dueB) return dueA < dueB ? -1 : 1;
    return text(a).localeCompare(text(b), "es");
  });
}

/** "Vence en 4 días", "Vence hoy", "Venció ayer"... */
export function dueLabel(daysUntilDue: number | null): string {
  if (daysUntilDue == null) return "Sin fecha de vencimiento";
  if (daysUntilDue === 0) return "Vence hoy";
  if (daysUntilDue === 1) return "Vence mañana";
  if (daysUntilDue === -1) return "Venció ayer";
  return daysUntilDue > 0
    ? `Vence en ${daysUntilDue} días`
    : `Venció hace ${-daysUntilDue} días`;
}
