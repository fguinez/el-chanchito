"use client";

// Inicio's "Próximos pagos": each credit card's statement to pay, by due date.
// It renders nothing while loading or when no card has something to say. Each
// row opens the card's own page in the dashboard, never a payment.

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  dueLabel,
  type UnknownAmount,
  type UpcomingPayment,
  type UpcomingPaymentsResponse,
} from "@/lib/upcoming-payments";
import { cn, formatAmount, formatPlainDateEs } from "@/lib/utils";

const TITLE_ID = "upcoming-payments-title";

export function UpcomingPaymentsCard() {
  const [payments, setPayments] = useState<UpcomingPayment[] | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    fetch("/api/upcoming-payments")
      .then((res) => {
        if (!res.ok) throw new Error("failed");
        return res.json();
      })
      .then((data: UpcomingPaymentsResponse) => setPayments(data.payments))
      .catch(() => setError(true));
  }, []);

  if (!error && !payments?.length) return null;

  return (
    <section aria-labelledby={TITLE_ID}>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">
            <h3 id={TITLE_ID}>Próximos pagos</h3>
          </CardTitle>
          <CardDescription>
            Lo facturado en tus tarjetas de crédito, por fecha de vencimiento.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {error ? (
            <p className="text-sm text-muted-foreground">
              No se pudieron cargar los próximos pagos.
            </p>
          ) : (
            <ul className="-mx-2 divide-y text-sm">
              {payments?.map((payment) => (
                <li key={payment.productId}>
                  <PaymentRow payment={payment} />
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </section>
  );
}

function PaymentRow({ payment }: { payment: UpcomingPayment }) {
  const { dueDate, status } = payment;
  const identity = [
    payment.institutionName,
    payment.last4 && `•••• ${payment.last4}`,
    payment.currency !== "CLP" && payment.currency,
  ].filter(Boolean);
  return (
    <Link
      href={`/institutions/${payment.institutionSlug}/${payment.productSlug}`}
      className="flex flex-col gap-x-4 gap-y-2 rounded-md px-2 py-3 hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring sm:flex-row sm:justify-between"
    >
      <div className="min-w-0 space-y-0.5">
        <p
          className={cn(
            "font-medium",
            status === "overdue" && "text-red-700 dark:text-red-400"
          )}
        >
          {dueLabel(payment.daysUntilDue)}
          {dueDate && (
            <span className="font-normal text-muted-foreground">
              {" · "}
              <time dateTime={dueDate.date}>
                {formatPlainDateEs(dueDate.date)}
              </time>
              {dueDate.estimated && " (estimada)"}
            </span>
          )}
        </p>
        <p className="wrap-anywhere">{payment.name}</p>
        <p className="text-xs wrap-anywhere text-muted-foreground">
          {identity.join(" · ")}
        </p>
      </div>
      <div className="min-w-0 space-y-1 sm:max-w-1/2 sm:text-right">
        <Figure payment={payment} />
      </div>
    </Link>
  );
}

/** The amount still owed and its state, or why there is no amount. */
function Figure({ payment }: { payment: UpcomingPayment }) {
  const { amount, currency, minimumPayment, unknown } = payment;
  const transferred = payment.transferredToLocalCurrency;
  if (unknown) {
    return (
      <>
        <p className="text-muted-foreground">Monto sin dato</p>
        <p className="text-xs text-muted-foreground">{unknownNote(unknown)}</p>
      </>
    );
  }
  return (
    <>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 sm:justify-end">
        {amount != null && (
          <span className="font-medium tabular-nums">
            {formatAmount(currency, amount)} por pagar
          </span>
        )}{" "}
        <StatusBadge status={payment.status} />
      </p>
      {payment.estimated && (
        <p className="text-xs text-muted-foreground">
          Estimado con los pagos leídos desde la facturación
        </p>
      )}
      {minimumPayment != null && (
        <p className="text-xs tabular-nums text-muted-foreground">
          Pago mínimo: {formatAmount(currency, minimumPayment)}
        </p>
      )}
      {transferred != null && (
        <p className="text-xs tabular-nums text-muted-foreground">
          Traspasado a pesos: {formatAmount(currency, transferred)}
        </p>
      )}
    </>
  );
}

/** Same words and colors as the "Facturación" card of the card's page. */
function StatusBadge({ status }: { status: UpcomingPayment["status"] }) {
  switch (status) {
    case "overdue":
      return <Badge variant="destructive">Vencido</Badge>;
    case "minimum_paid":
      return <Badge variant="secondary">Mínimo pagado</Badge>;
    case "paid":
      return (
        <Badge
          variant="outline"
          className="border-green-200 text-green-700 dark:border-green-900 dark:text-green-400"
        >
          Pagada
        </Badge>
      );
    case "pending":
      return (
        <Badge
          variant="secondary"
          className="bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200"
        >
          Pendiente
        </Badge>
      );
    default:
      return null;
  }
}

function unknownNote(unknown: UnknownAmount): string {
  switch (unknown.reason) {
    case "stale":
      return unknown.readOn
        ? `La última lectura es del ${formatPlainDateEs(unknown.readOn)}.`
        : "Esta tarjeta todavía no se ha leído.";
    case "statement_missing":
      return unknown.closedOn
        ? `Falta leer el estado de cuenta del ${formatPlainDateEs(unknown.closedOn)}.`
        : "Falta leer la fecha del estado de cuenta.";
    case "not_reported":
      return "La última lectura no trae el monto facturado.";
  }
}
