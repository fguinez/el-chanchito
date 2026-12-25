"use client";

// Gastos > Recurrentes: the subscriptions and bills detected in the movements
// (lib/recurring-charges), each with the charges it is based on, a movement's
// detail panel (`?txn=`) on top, and a button that opens a pre-filled
// Presupuesto item.

import { Suspense, useEffect, useState } from "react";
import { RecurringChargeRow } from "@/components/expenses/RecurringChargeRow";
import { TransactionDetailSheet } from "@/components/transactions/transaction-detail-sheet";
import { useSelectedTransaction } from "@/components/transactions/use-selected-transaction";
import { plural } from "@/components/categories/shared";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type { RecurringChargesResponse } from "@/lib/recurring-charges-db";
import { formatCLP } from "@/lib/utils";

// useSearchParams needs a Suspense boundary for the static prerender.
export default function RecurringChargesPage() {
  return (
    <Suspense fallback={<p className="text-muted-foreground">Cargando...</p>}>
      <RecurringView />
    </Suspense>
  );
}

function RecurringView() {
  const { selectedTxnId, selectTransaction } = useSelectedTransaction();
  const [data, setData] = useState<RecurringChargesResponse | null>(null);
  const [error, setError] = useState(false);
  const [message, setMessage] = useState("");
  // The charges added from here, the last one at the end: their button becomes
  // a link at once, so a failed reload cannot invite a duplicate.
  const [addedIds, setAddedIds] = useState<string[]>([]);
  // Bumped to read the charges again, keeping the ones shown meanwhile.
  const [version, setVersion] = useState(0);
  const reload = () => setVersion((v) => v + 1);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/recurring-charges", { signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error("failed");
        return res.json();
      })
      .then((body: RecurringChargesResponse) => {
        setData(body);
        setError(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [version]);

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>
            <h3>Cobros recurrentes</h3>
          </CardTitle>
          <CardDescription>
            Suscripciones y cuentas que llegan cada mes, cerca del mismo día y
            por un monto parecido, al menos tres veces. Una compra en cuotas que
            el banco no marca como tal puede aparecer aquí.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p role="status" className="sr-only">
            {message}
          </p>
          {error && (
            <p
              role="alert"
              className="text-sm text-destructive dark:text-destructive-foreground"
            >
              No se pudieron cargar los cobros recurrentes. Recarga la página.
            </p>
          )}
          {!data ? (
            !error && <p className="text-muted-foreground">Cargando...</p>
          ) : data.charges.length === 0 ? (
            <p className="text-muted-foreground">
              {data.stale > 0
                ? staleNote(data.stale)
                : "Todavía no hay cobros que se repitan todos los meses."}
            </p>
          ) : (
            <>
              <Totals data={data} />
              <ul className="divide-y border-t">
                {data.charges.map((charge) => (
                  <RecurringChargeRow
                    key={charge.id}
                    charge={charge}
                    today={data.today}
                    added={addedIds.includes(charge.id)}
                    focusBudget={charge.id === addedIds.at(-1)}
                    onOpenTransaction={selectTransaction}
                    onAdded={() => {
                      setAddedIds([...addedIds, charge.id]);
                      setMessage(`${charge.label}: agregado a Presupuesto.`);
                      reload();
                    }}
                  />
                ))}
              </ul>
            </>
          )}
        </CardContent>
      </Card>
      <TransactionDetailSheet
        transactionId={selectedTxnId}
        onClose={() => selectTransaction(null)}
        onChanged={reload}
      />
    </>
  );
}

function staleNote(count: number): string {
  return `No se ${count === 1 ? "muestra" : "muestran"} ${plural(count, "cobro", "cobros")}: los datos de su producto tienen meses de atraso.`;
}

/** The monthly and yearly cost in pesos, without the charges that did not
 *  arrive or cannot be converted. */
function Totals({ data }: { data: RecurringChargesResponse }) {
  const arriving = data.charges.filter((c) => c.status !== "missing");
  const counted = arriving.filter((c) => c.monthlyClp !== null);
  const monthly = counted.reduce((sum, c) => sum + c.monthlyClp!, 0);
  const missing = data.charges.length - arriving.length;
  const unconverted = arriving.length - counted.length;
  const notes = [
    missing > 0 && `Sin contar ${plural(missing, "cobro que no llegó", "cobros que no llegaron")}.`,
    unconverted > 0 &&
      `Sin contar ${plural(unconverted, "cobro", "cobros")} en una moneda sin tipo de cambio.`,
    data.stale > 0 && staleNote(data.stale),
    counted.some((c) => c.currency !== "CLP") && "Otras monedas, al tipo de cambio de hoy.",
  ].filter(Boolean);
  return (
    <div className="space-y-1">
      <dl className="flex flex-wrap gap-x-8 gap-y-3">
        <div>
          <dt className="text-sm text-muted-foreground">Al mes</dt>
          <dd className="text-2xl font-bold tabular-nums">{formatCLP(monthly)}</dd>
        </div>
        <div>
          <dt className="text-sm text-muted-foreground">Al año</dt>
          <dd className="text-2xl font-bold tabular-nums">{formatCLP(monthly * 12)}</dd>
        </div>
      </dl>
      <p className="text-xs text-muted-foreground">
        {plural(counted.length, "cobro", "cobros")}. {notes.join(" ")}
      </p>
    </div>
  );
}
