// The monthly budget (Presupuesto): how the monthly income splits among the
// budget items (fixed_expenses rows, by kind) and what is left over. Pure, so
// the page can recompute it on every keystroke and it unit-tests in isolation.
//
// An item allocates its personal amount (the shared ratio applied, a negative
// one counting as 0) and counts only while it is active on `today`, the
// caller's local day (formatLocalDate).
// Shares are raw percents of the income (12.5 means 12,5%), null while the
// income is 0.

import { FIXED_EXPENSE_KINDS, type FixedExpenseKind } from "./db/schema";
import { parseClpInput } from "./clp-input";
import {
  DEFAULT_SHARED_RATIO,
  fixedExpensePersonalAmount,
  fixedExpenseStatus,
  isCalendarDate,
  type FixedExpense,
} from "./fixed-expenses";

/** Id of the draft item (the add form's unsaved values) in a summary. */
export const DRAFT_ITEM_ID = "draft";

/** An unsaved item previewed in the summary before it is added. */
export type BudgetDraft = Omit<FixedExpense, "id">;

export interface BudgetItemShare {
  id: string;
  name: string;
  kind: FixedExpenseKind;
  /** Personal amount, the shared ratio applied. */
  amount: number;
  share: number | null;
  draft: boolean;
}

export interface BudgetKindTotal {
  kind: FixedExpenseKind;
  /** Every active item of the kind, the draft included. */
  total: number;
  /** The draft's part of `total` (0 without a draft of this kind). */
  draftAmount: number;
  share: number | null;
  /** Largest first. */
  items: BudgetItemShare[];
}

export interface BudgetSummary {
  income: number;
  /** Sum of every kind's total. */
  allocated: number;
  allocatedShare: number | null;
  /** income - allocated, never below 0. */
  remaining: number;
  remainingShare: number | null;
  /** allocated - income when the allocations exceed the income, else 0. */
  deficit: number;
  deficitShare: number | null;
  /** Always the three kinds, in FIXED_EXPENSE_KINDS order. */
  kinds: BudgetKindTotal[];
}

/** `amount` as a percent of `income`, or null while there is no income. */
export function incomeShare(amount: number, income: number): number | null {
  return income > 0 ? (amount / income) * 100 : null;
}

export function budgetSummary(
  items: readonly FixedExpense[],
  income: number,
  today: string,
  draft?: BudgetDraft | null
): BudgetSummary {
  const all: (FixedExpense & { draft: boolean })[] = items.map((item) => ({
    ...item,
    draft: false,
  }));
  if (draft) all.push({ ...draft, id: DRAFT_ITEM_ID, draft: true });

  const kinds = FIXED_EXPENSE_KINDS.map((kind) => {
    const shares: BudgetItemShare[] = all
      .filter(
        (item) =>
          item.kind === kind && fixedExpenseStatus(item, today) === "active"
      )
      .map((item) => {
        // A negative amount (only legacy rows can hold one) would push Sobra
        // past the income, so it allocates nothing.
        const amount = Math.max(fixedExpensePersonalAmount(item), 0);
        return {
          id: item.id,
          name: item.name,
          kind,
          amount,
          share: incomeShare(amount, income),
          draft: item.draft,
        };
      })
      .sort((a, b) => b.amount - a.amount);
    const total = shares.reduce((sum, item) => sum + item.amount, 0);
    const draftAmount = shares
      .filter((item) => item.draft)
      .reduce((sum, item) => sum + item.amount, 0);
    return {
      kind,
      total,
      draftAmount,
      share: incomeShare(total, income),
      items: shares,
    };
  });

  const allocated = kinds.reduce((sum, kind) => sum + kind.total, 0);
  const remaining = Math.max(income - allocated, 0);
  const deficit = Math.max(allocated - income, 0);
  return {
    income,
    allocated,
    allocatedShare: incomeShare(allocated, income),
    remaining,
    remainingShare: incomeShare(remaining, income),
    deficit,
    deficitShare: incomeShare(deficit, income),
    kinds,
  };
}

/**
 * The add form's values as a draft to preview, or null while there is
 * nothing to show. The amount is read as parseFixedExpenseForm reads it
 * (parseClpInput), and only one above 0 previews: 0 has nothing to draw, and
 * the form refuses a negative one. An empty name reads as "Nuevo
 * item"; a shared draft with a half-typed ratio previews at the default
 * ratio; bad dates count as no bound (the form will refuse them on Agregar).
 */
export function budgetDraft(input: {
  name: string;
  kind: FixedExpenseKind;
  amount: string;
  isShared: boolean;
  sharedRatio: string;
  activeFrom: string;
  activeTo: string;
}): BudgetDraft | null {
  const amount = parseClpInput(input.amount);
  if (!amount.ok || amount.value <= 0) return null;

  let sharedRatio: string | null = null;
  if (input.isShared) {
    const ratio = Number(input.sharedRatio.trim());
    sharedRatio =
      input.sharedRatio.trim() && Number.isFinite(ratio) && ratio >= 0 && ratio <= 1
        ? String(ratio)
        : DEFAULT_SHARED_RATIO;
  }

  const bound = (value: string) =>
    isCalendarDate(value.trim()) ? value.trim() : null;
  return {
    name: input.name.trim() || "Nuevo item",
    kind: input.kind,
    amount: amount.value,
    isShared: input.isShared,
    sharedRatio,
    activeFrom: bound(input.activeFrom),
    activeTo: bound(input.activeTo),
  };
}

export type IncomeParse =
  | { ok: true; value: number }
  | { ok: false; reason: "format" | "range" };

/**
 * The income field's text as whole CLP (see parseClpInput), except that empty
 * means 0 and a negative income fails with "format".
 */
export function parseIncomeInput(raw: string): IncomeParse {
  const parsed = parseClpInput(raw);
  if (parsed.ok) {
    return parsed.value < 0 ? { ok: false, reason: "format" } : parsed;
  }
  return parsed.reason === "empty"
    ? { ok: true, value: 0 }
    : { ok: false, reason: parsed.reason };
}
