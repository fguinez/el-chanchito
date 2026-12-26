"use client";

// Why a spending total is lower than the gross expenses the Gastos cards and
// the detail panels show, under each chart or table that nets refunds: one
// sentence, and a table per category (or rubro) on demand.

import {
  SPEND_NOISE,
  spendBreakdown,
  spendKey,
  type CategorySpendSummary,
  type SpendDimension,
} from "@/lib/category-spend";
import { formatAmount } from "@/lib/utils";

const TEXTS = {
  category: {
    column: "Categoría",
    same: "de la misma categoría",
    unassigned: "sin categoría",
  },
  rubro: { column: "Rubro", same: "del mismo rubro", unassigned: "sin rubro" },
} as const;

/** Expenses in other currencies inside a peso figure. */
export function ConvertedNote({ amount }: { amount: number }) {
  if (!(amount > SPEND_NOISE)) return null;
  return (
    <>
      Incluye {formatAmount("CLP", Math.round(amount))} de gastos en otras monedas, al
      tipo de cambio actual.
    </>
  );
}

/** `parts` are the summaries the total adds up: one for a donut, one per month
 *  for bars or a month table (`byMonth`). Nothing when the total is the gross
 *  expenses, in one currency, and no income was left out of it. */
export function SpendBreakdownNote({
  parts,
  dimension,
  currency,
  byMonth = false,
}: {
  parts: readonly CategorySpendSummary[];
  dimension: SpendDimension;
  currency: string;
  byMonth?: boolean;
}) {
  const breakdown = spendBreakdown(parts);
  const { expenses, refunds, total, entries, carried } = breakdown;
  const { unassignedIncome, convertedExpenses } = breakdown;
  const netted = refunds > SPEND_NOISE;
  if (![refunds, carried, unassignedIncome, convertedExpenses].some((v) => v > SPEND_NOISE)) {
    return null;
  }

  const texts = TEXTS[dimension];
  const amount = (value: number) => formatAmount(currency, value);
  const cell = "py-1 pl-2 text-right tabular-nums sm:pl-3";
  return (
    <div className="mt-3 space-y-1 text-xs text-muted-foreground">
      {netted && (
        <p>
          Gasto neto total {amount(total)}: {amount(expenses)} brutos menos {amount(refunds)} en
          devoluciones {texts.same}
          {byMonth && " en el mismo mes"}.
        </p>
      )}
      {carried > SPEND_NOISE && (
        <p>
          {netted && "Otros "}
          {amount(carried)} en devoluciones o ingresos superan el gasto mostrado de su mes
          y no se descuentan.
        </p>
      )}
      {unassignedIncome > SPEND_NOISE && (
        <p>
          No se descuentan {amount(unassignedIncome)} en ingresos {texts.unassigned}.
        </p>
      )}
      {convertedExpenses > SPEND_NOISE && (
        <p>
          <ConvertedNote amount={convertedExpenses} />
        </p>
      )}
      {netted && (
        <details>
          <summary className="w-fit cursor-pointer rounded-sm underline underline-offset-4 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
            Ver desglose
          </summary>
          <div className="mt-2 max-w-xl overflow-x-auto">
            <table className="w-full" aria-label="Desglose del gasto neto">
              <thead>
                <tr className="border-b">
                  <th scope="col" className="py-1 text-left font-medium">
                    {texts.column}
                  </th>
                  {["Bruto", "Devuelto", "Neto"].map((label) => (
                    <th key={label} scope="col" className="py-1 pl-2 text-right font-medium sm:pl-3">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {entries.map((e) => (
                  <tr key={spendKey(e.key)}>
                    <th scope="row" className="py-1 text-left font-normal text-foreground">
                      {e.name}
                    </th>
                    <td className={cell}>{amount(e.expenses)}</td>
                    <td className={cell}>
                      {e.refunds > SPEND_NOISE ? `-${amount(e.refunds)}` : "-"}
                    </td>
                    <td className={`${cell} text-foreground`}>{amount(e.total)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t font-medium text-foreground">
                  <th scope="row" className="py-1 text-left font-medium">
                    Total
                  </th>
                  <td className={cell}>{amount(expenses)}</td>
                  <td className={cell}>{refunds > SPEND_NOISE ? `-${amount(refunds)}` : "-"}</td>
                  <td className={cell}>{amount(total)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </details>
      )}
    </div>
  );
}
