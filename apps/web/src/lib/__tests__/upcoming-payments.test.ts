import { describe, expect, it } from "vitest";
import { summarizeBilling, type BillingTransactionInput } from "@/lib/card-billing";
import {
  dueLabel,
  sortUpcomingPayments,
  toUpcomingPayment,
  type PaymentCard,
  type UpcomingPayment,
} from "@/lib/upcoming-payments";

// Synthetic figures only: a fake card ending in 1234, $ 1.000.000 billed.
const CARD: PaymentCard = {
  productId: "p-1",
  institutionSlug: "banco-de-prueba",
  institutionName: "Banco de Prueba",
  productSlug: "tarjeta",
  name: "Tarjeta de prueba",
  last4: "1234",
  currency: "CLP",
};
const STATEMENT = {
  kind: "credit_card" as const,
  available: 2500000,
  statement_date: "2026-10-15",
  next_statement_date: "2026-11-15",
  payment_due_date: "2026-11-05",
  billed_amount: 1000000,
  minimum_payment: 100000,
};

function paid(amount: number, transactionDate = "2026-10-20"): BillingTransactionInput {
  return { amount, transactionDate, billingStatus: null, statementDate: null };
}

/** The list entry of a card read at noon of `today` (or `readAt`). */
function entry({
  today = "2026-11-01",
  metrics = STATEMENT as Record<string, unknown>,
  attributes = { kind: "credit_card" } as Record<string, unknown>,
  transactions = [] as BillingTransactionInput[],
  truncated = false,
  readAt = undefined as Date | null | undefined,
  reportedBefore = false,
} = {}): UpcomingPayment | null {
  const now = new Date(`${today}T15:00:00Z`);
  const billing = summarizeBilling({
    kind: "credit_card",
    attributes: attributes as never,
    metrics: metrics as never,
    transactions,
    truncated,
    today,
  });
  return toUpcomingPayment(
    CARD,
    billing!.summary,
    { readAt: readAt === undefined ? now : readAt, reportedBefore, now }
  );
}

describe("toUpcomingPayment", () => {
  it("says what is owed and when it is due", () => {
    expect(entry()).toEqual({
      ...CARD,
      status: "pending",
      dueDate: { date: "2026-11-05", estimated: false },
      daysUntilDue: 4,
      amount: 1000000,
      estimated: false,
      minimumPayment: 100000,
      transferredToLocalCurrency: null,
      unknown: null,
    });
  });

  it("is still pending on the due day and overdue from the next one", () => {
    expect(entry({ today: "2026-11-05" })).toMatchObject({
      status: "pending",
      daysUntilDue: 0,
    });
    expect(entry({ today: "2026-11-06" })).toMatchObject({
      status: "overdue",
      daysUntilDue: -1,
      amount: 1000000,
    });
  });

  it("marks an amount net of payments as an estimate", () => {
    expect(entry({ transactions: [paid(50000)] })).toMatchObject({
      status: "pending",
      amount: 950000,
      estimated: true,
      minimumPayment: 100000,
    });
  });

  it("is never overdue once the minimum is covered", () => {
    expect(
      entry({ today: "2026-11-07", transactions: [paid(100000)] })
    ).toMatchObject({
      status: "minimum_paid",
      amount: 900000,
      minimumPayment: null,
    });
  });

  it("shows a paid statement, with no amount, until its due date passes", () => {
    const transactions = [paid(1000000)];
    expect(entry({ transactions })).toMatchObject({
      status: "paid",
      amount: null,
      estimated: true,
      minimumPayment: null,
    });
    expect(entry({ today: "2026-11-06", transactions })).toBeNull();
  });

  it("says nothing for a statement that billed nothing", () => {
    expect(entry({ metrics: { ...STATEMENT, billed_amount: 0 } })).toBeNull();
  });

  it("gives no amount once a closing passed without its statement", () => {
    expect(
      entry({ today: "2026-11-17", attributes: { kind: "credit_card", due_day: 5 } })
    ).toMatchObject({
      status: "unknown",
      dueDate: { date: "2026-12-05", estimated: true },
      amount: null,
      minimumPayment: null,
      unknown: { reason: "statement_missing", closedOn: "2026-11-15" },
    });
  });

  it.each([
    ["pending", []],
    ["paid", [paid(1000000)]],
  ])("gives no amount for a %s statement read over two days ago", (_name, transactions) => {
    // 02:00 UTC on the 30th is still the 29th in Santiago.
    expect(
      entry({ transactions, readAt: new Date("2026-10-30T02:00:00Z") })
    ).toMatchObject({
      status: "unknown",
      amount: null,
      estimated: false,
      unknown: { reason: "stale", readOn: "2026-10-29" },
    });
  });

  it("gives no overdue alarm from an old reading", () => {
    expect(
      entry({ today: "2026-11-10", readAt: new Date("2026-11-04T15:00:00Z") })
    ).toMatchObject({ status: "unknown", daysUntilDue: -5, amount: null });
  });

  it("trusts a reading up to two days old", () => {
    expect(entry({ readAt: new Date("2026-10-30T15:00:00Z") })).toMatchObject({
      status: "pending",
    });
  });

  it("lists a card with no billed amount only while its due date is ahead", () => {
    const attributes = { kind: "credit_card", statement_day: 15, due_day: 5 };
    const metrics = { kind: "credit_card", available: 2500000 };
    expect(entry({ attributes, metrics })).toMatchObject({
      status: "unknown",
      dueDate: { date: "2026-11-05", estimated: true },
      amount: null,
      unknown: { reason: "not_reported" },
    });
    expect(entry({ today: "2026-11-06", attributes, metrics })).toBeNull();
    expect(entry({ attributes: { kind: "credit_card" }, metrics })).toBeNull();
  });

  it("keeps a card whose last reading missed the statement", () => {
    const metrics = { kind: "credit_card", available: 2500000 };
    // No dates at all (BCI Lider), then a due day that already passed.
    expect(entry({ metrics, reportedBefore: true })).toMatchObject({
      status: "unknown",
      dueDate: null,
      amount: null,
      unknown: { reason: "not_reported" },
    });
    expect(
      entry({
        today: "2026-11-07",
        metrics,
        attributes: { kind: "credit_card", statement_day: 15, due_day: 5 },
        reportedBefore: true,
      })
    ).toMatchObject({ status: "unknown", daysUntilDue: -2, amount: null });
  });

  it("blames the old reading before the missing amount", () => {
    const attributes = { kind: "credit_card", statement_day: 15, due_day: 5 };
    const metrics = { kind: "credit_card", available: 2500000 };
    expect(
      entry({ attributes, metrics, readAt: new Date("2026-10-20T15:00:00Z") })
    ).toMatchObject({ unknown: { reason: "stale", readOn: "2026-10-20" } });
    expect(entry({ attributes, metrics, readAt: null })).toMatchObject({
      unknown: { reason: "stale", readOn: null },
    });
  });

  it("carries the debt moved to pesos without subtracting it", () => {
    expect(
      entry({ metrics: { ...STATEMENT, transferred_to_local_currency: 1000000 } })
    ).toMatchObject({ amount: 1000000, transferredToLocalCurrency: 1000000 });
  });

  it("keeps a debt whose due date is not known", () => {
    expect(
      entry({ metrics: { ...STATEMENT, payment_due_date: null } })
    ).toMatchObject({ status: "pending", dueDate: null, daysUntilDue: null });
  });

  it("marks the figure as an estimate when the movements were cut short", () => {
    expect(
      entry({ transactions: [paid(-999999, "2026-10-31")], truncated: true })
    ).toMatchObject({ amount: 1000000, estimated: true });
  });
});

describe("sortUpcomingPayments", () => {
  const due = (productId: string, date: string | null, name = "Tarjeta") =>
    ({
      ...CARD,
      productId,
      name,
      dueDate: date ? { date, estimated: false } : null,
    }) as UpcomingPayment;

  it("puts the earliest due date first and undated cards last", () => {
    const sorted = sortUpcomingPayments([
      due("undated", null),
      due("later", "2027-01-02"),
      due("b", "2026-12-30", "B"),
      due("a", "2026-12-30", "A"),
      due("overdue", "2026-11-05"),
    ]);
    expect(sorted.map((p) => p.productId)).toEqual([
      "overdue",
      "a",
      "b",
      "later",
      "undated",
    ]);
  });
});

describe("dueLabel", () => {
  it.each([
    [null, "Sin fecha de vencimiento"],
    [4, "Vence en 4 días"],
    [1, "Vence mañana"],
    [0, "Vence hoy"],
    [-1, "Venció ayer"],
    [-3, "Venció hace 3 días"],
  ])("%s -> %s", (days, label) => {
    expect(dueLabel(days)).toBe(label);
  });
});
