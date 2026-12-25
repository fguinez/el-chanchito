"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { FixedExpenseEditDialog } from "@/components/fixed-expenses/fixed-expense-edit-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { addDays, MISSING_MARGIN_DAYS } from "@/lib/recurring-charges";
import type { RecurringChargeItem } from "@/lib/recurring-charges-db";
import { cn, formatAmount, formatCLP, formatPlainDateEs } from "@/lib/utils";

const WARNING = "border-amber-600/50 text-amber-700 dark:text-amber-400";

/** "este mes", or "en mayo" when the due day was in an earlier month. */
function monthPhrase(date: string, today: string): string {
  if (date.slice(0, 7) === today.slice(0, 7)) return "este mes";
  const month = new Date(`${date}T12:00:00`).toLocaleDateString("es-CL", { month: "long" });
  return `en ${month}`;
}

function StandingLine({ charge }: { charge: RecurringChargeItem }) {
  const due = formatPlainDateEs(charge.expectedDate);
  if (charge.status === "ok") return <>Próximo: cerca del {due}.</>;
  if (charge.status === "missing") return <>Se esperaba cerca del {due}.</>;
  return (
    <>
      Se esperaba cerca del {due}.{" "}
      {charge.coveredThrough &&
      charge.coveredThrough > addDays(charge.expectedDate, MISSING_MARGIN_DAYS)
        ? "Faltan lecturas de esos días: no se sabe si llegó."
        : charge.coveredThrough
        ? `Los datos de este producto llegan hasta el ${formatPlainDateEs(charge.coveredThrough)}: todavía no se sabe si llegó.`
        : "No se sabe si los datos de este producto están al día."}
    </>
  );
}

/** One detected charge: cost, usual day, what changed, the movements behind it
 *  and its Presupuesto item. */
export function RecurringChargeRow({
  charge,
  today,
  added,
  focusBudget,
  onOpenTransaction,
  onAdded,
}: {
  charge: RecurringChargeItem;
  today: string;
  /** Just saved from here, whether or not the list was read again since. */
  added: boolean;
  /** Move the focus to the Presupuesto link once there is one. */
  focusBudget: boolean;
  onOpenTransaction: (id: string) => void;
  onAdded: () => void;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const budgetLink = useRef<HTMLAnchorElement>(null);
  const { budget, priceChange, monthlyClp } = charge;
  const inBudget = added || budget?.named === true;
  const count = charge.occurrences.length;

  useEffect(() => {
    if (focusBudget && inBudget) budgetLink.current?.focus();
  }, [focusBudget, inBudget]);

  return (
    <li className="space-y-2 py-4">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
        <div className="min-w-0 flex-1 basis-56 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="min-w-0 font-medium break-words">{charge.label}</h4>
            {priceChange && (
              <Badge variant="outline" className={cn(priceChange.percent > 0 && WARNING)}>
                {priceChange.percent > 0 ? "Subió" : "Bajó"}{" "}
                {Math.round(Math.abs(priceChange.percent))}%
              </Badge>
            )}
            {charge.status === "missing" && (
              <Badge variant="outline" className={WARNING}>
                No llegó {monthPhrase(charge.expectedDate, today)}
              </Badge>
            )}
          </div>
          <p className="text-sm text-muted-foreground">
            {charge.institutionName} · {charge.productName} · Cerca del día {charge.day}
          </p>
          <p className="text-sm text-muted-foreground">
            <StandingLine charge={charge} />
            {priceChange && <> Precio nuevo desde el {formatPlainDateEs(priceChange.since)}.</>}
          </p>
        </div>
        <div className="space-y-0.5 tabular-nums sm:text-right">
          <p className="font-semibold">
            {formatAmount(charge.currency, charge.monthly)}
            <span className="font-normal text-muted-foreground">
              {charge.variable ? " al mes en promedio" : " al mes"}
            </span>
          </p>
          <p className="text-sm text-muted-foreground">
            {formatAmount(charge.currency, charge.yearly)} al año
          </p>
          {charge.currency !== "CLP" && monthlyClp !== null && (
            <p className="text-sm text-muted-foreground">≈ {formatCLP(monthlyClp)} al mes</p>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Button
          variant="ghost"
          size="sm"
          className="-ml-2.5"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => setOpen(!open)}
        >
          <ChevronDown className={cn("transition-transform", open && "rotate-180")} aria-hidden />
          {open ? "Ocultar" : "Ver"} los {count} cobros
          <span className="sr-only"> de {charge.label}</span>
        </Button>
        {inBudget ? (
          <Link
            ref={budgetLink}
            href="/budget"
            className="text-sm underline underline-offset-4 hover:text-muted-foreground"
          >
            {budget?.named ? `En Presupuesto: ${budget.name}` : "En Presupuesto"}
          </Link>
        ) : (
          <>
            <FixedExpenseEditDialog
              expense={{
                name: charge.suggestedName,
                amount: monthlyClp,
                kind: charge.variable ? "estimated" : "fixed",
                isShared: false,
                sharedRatio: null,
                activeFrom: null,
                activeTo: null,
              }}
              trigger={
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={`Agregar a Presupuesto: ${charge.label}`}
                >
                  Agregar a Presupuesto
                </Button>
              }
              onSaved={onAdded}
            />
            {budget && (
              <span className="text-sm text-muted-foreground">
                ¿Es «{budget.name}»? Ese item tiene el mismo monto.
              </span>
            )}
          </>
        )}
      </div>

      <ul id={listId} hidden={!open} className="max-w-md text-sm">
        {charge.occurrences.map((occurrence) => (
          <li key={occurrence.id}>
            <button
              type="button"
              onClick={() => onOpenTransaction(occurrence.id)}
              className="flex w-full justify-between gap-4 rounded-md px-2 py-1.5 tabular-nums hover:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
            >
              <span>{formatPlainDateEs(occurrence.date)}</span>
              <span>{formatAmount(charge.currency, occurrence.amount)}</span>
            </button>
          </li>
        ))}
      </ul>
    </li>
  );
}
