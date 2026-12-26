"use client";

import { useEffect, useId, useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { WealthChangeRow } from "@/lib/wealth-changes";
import { cn, formatCLP, formatPlainDateEs, formatSignedCLP } from "@/lib/utils";
import {
  describeChange,
  groupChanges,
  periodPresets,
  refusalText,
  sumChanges,
  type WealthChangesResponse,
} from "./wealth-changes";

/** A computed point of the series, as the page already holds it. */
export type ComputedPoint = {
  snapshotDate: string;
  patrimonio: number;
  deuda: number;
};

type Period = { from: string; to: string };
type Result =
  | { period: Period; changes: WealthChangesResponse }
  | { period: Period; error: string; field: "from" | "to" | null };

const RAISED = "text-green-700 dark:text-green-400";
const LOWERED = "text-red-700 dark:text-red-400";
const LOAD_ERROR = "No se pudo cargar el detalle. Inténtalo de nuevo.";

async function loadChanges(period: Period, signal: AbortSignal): Promise<Result> {
  const res = await fetch(`/api/wealth/changes?${new URLSearchParams(period)}`, {
    signal,
  });
  const body = await res.json();
  if (res.ok) return { period, changes: body };
  if (body.reason) return { period, error: refusalText(body), field: "from" };
  return { period, error: LOAD_ERROR, field: null };
}

/** `line` with its dates and amounts kept from breaking at their hyphens. */
function unbroken(line: string) {
  return line
    .split(/([+-]?\$[\d.]*\d|\d{2}-\d{2}-\d{4})/)
    .map((part, i) =>
      i % 2 === 1 ? (
        <span key={i} className="whitespace-nowrap">
          {part}
        </span>
      ) : (
        part
      )
    );
}

function ChangeRow({ row, tone }: { row: WealthChangeRow; tone?: string }) {
  return (
    <li className="flex items-start justify-between gap-4 py-2">
      <div className="min-w-0 text-sm wrap-anywhere">
        <Link
          href={`/institutions/${row.institutionSlug}/${row.slug}`}
          className="font-medium underline-offset-4 hover:underline"
        >
          {row.name}
        </Link>{" "}
        <span className="text-muted-foreground">{row.institutionName}</span>
        {describeChange(row).map((line) => (
          <p key={line} className="text-muted-foreground">
            {unbroken(line)}
          </p>
        ))}
      </div>
      <span
        className={cn("shrink-0 text-sm font-medium tabular-nums", tone)}
      >
        {formatSignedCLP(row.change)}
      </span>
    </li>
  );
}

function ChangeGroup({
  title,
  note,
  rows,
  tone,
}: {
  title: string;
  note?: string;
  rows: WealthChangeRow[];
  tone?: string;
}) {
  const id = useId();
  if (rows.length === 0) return null;
  return (
    <section>
      <div className="flex items-baseline justify-between gap-4 border-b pb-1">
        <h4 id={id} className="text-sm font-semibold">
          {title}
        </h4>
        <span className={cn("shrink-0 text-sm font-semibold tabular-nums", tone)}>
          {formatSignedCLP(sumChanges(rows))}
        </span>
      </div>
      {note && <p className="pt-2 text-sm text-muted-foreground">{note}</p>}
      <ul aria-labelledby={id} className="divide-y">
        {rows.map((row) => (
          <ChangeRow key={row.productId} row={row} tone={tone} />
        ))}
      </ul>
    </section>
  );
}

function Summary({
  changes,
  asked,
}: {
  changes: WealthChangesResponse;
  asked: Period;
}) {
  const { from, to, change } = changes;
  if (from.date === to.date) {
    return (
      <p className="text-sm">
        No hay registros nuevos entre esas fechas: el último es del{" "}
        {formatPlainDateEs(from.date)}.
      </p>
    );
  }
  const verb = change > 0 ? "subió" : change < 0 ? "bajó" : "no cambió";
  return (
    <>
      <p className="text-sm">
        Entre el {formatPlainDateEs(from.date)} y el {formatPlainDateEs(to.date)}{" "}
        tu ahorro neto {verb}
        {change !== 0 && (
          <>
            {" "}
            <strong>{formatCLP(Math.abs(change))}</strong>
          </>
        )}
        .
      </p>
      <p className="text-sm text-muted-foreground">
        Patrimonio {formatSignedCLP(to.patrimonio - from.patrimonio)}, deuda{" "}
        {formatSignedCLP(to.deuda - from.deuda)}.
      </p>
      {(from.date !== asked.from || to.date !== asked.to) && (
        <p className="text-sm text-muted-foreground">
          Para un día sin registro se usa el último anterior.
        </p>
      )}
    </>
  );
}

function Breakdown({ changes }: { changes: WealthChangesResponse }) {
  const groups = groupChanges(changes.rows, changes.from.date);
  const quiet = groups.unchanged.length;
  return (
    <div className="space-y-6">
      <ChangeGroup
        title="Subieron tu ahorro neto"
        rows={groups.raised}
        tone={RAISED}
      />
      <ChangeGroup
        title="Bajaron tu ahorro neto"
        rows={groups.lowered}
        tone={LOWERED}
      />
      <ChangeGroup
        title="Cambios de registro"
        note="El primer saldo registrado de un producto no es una ganancia ni una pérdida: el total cambia porque empezó a contarse, o dejó de hacerlo."
        rows={groups.recorded}
      />
      <ChangeGroup
        title="Sin efecto, con un aviso"
        rows={groups.flagged}
      />
      {quiet > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">
            {quiet === 1
              ? "1 producto sin cambios"
              : `${quiet} productos sin cambios`}
          </summary>
          <ul aria-label="Productos sin cambios" className="divide-y">
            {groups.unchanged.map((row) => (
              <ChangeRow key={row.productId} row={row} />
            ))}
          </ul>
        </details>
      )}
      <div className="space-y-2 text-sm text-muted-foreground">
        <p>
          Las dos fechas se valoran con los tipos de cambio y precios de cripto
          de hoy, igual que el gráfico. Por eso aquí no se ve cuánto subieron o
          bajaron el dólar, otras monedas o las criptomonedas.
        </p>
        <p>
          Que un producto suba no significa que haya rendido: puede ser un
          depósito o un traspaso desde otro producto. Solo se habla de
          rentabilidad cuando los datos permiten separarla.
        </p>
      </div>
    </div>
  );
}

/**
 * "¿Qué movió mi patrimonio?": the products behind the difference between two
 * days of the chart. `points` are the computed ones (legacy totals have no
 * products), oldest first. `onOutdated` reloads the series when the breakdown
 * was valued with newer rates or balances than the ones on screen, so both
 * always show the same difference.
 */
export function WealthChangesCard({
  points,
  onOutdated,
}: {
  points: ComputedPoint[];
  onOutdated: () => void;
}) {
  const id = useId();
  const first = points[0]?.snapshotDate;
  const last = points[points.length - 1]?.snapshotDate;
  const presets = useMemo(
    () => (first && last && first < last ? periodPresets(first, last) : []),
    [first, last]
  );

  /** A preset's label, or the dates applied from the form. */
  const [choice, setChoice] = useState<string | Period | null>(null);
  const [draft, setDraft] = useState<Period | null>(null);
  const [formError, setFormError] = useState<{
    message: string;
    field: "from" | "to";
  } | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  /** Bumped on every choice, so asking for the same dates again retries. */
  const [attempt, setAttempt] = useState(0);

  const preset =
    typeof choice === "object" && choice !== null
      ? null
      : (presets.find((p) => p.label === choice) ?? presets[0] ?? null);
  const from = preset ? preset.from : (choice as Period | null)?.from;
  const to = preset ? last : (choice as Period | null)?.to;

  // The chart's totals for these dates: when a reload moves them, so must the
  // breakdown.
  const shown = [from, to]
    .map((day) => day && points.findLast((p) => p.snapshotDate <= day))
    .map((point) => point && `${point.patrimonio}/${point.deuda}`)
    .join();

  useEffect(() => {
    if (!from || !to) return;
    const period = { from, to };
    const controller = new AbortController();
    loadChanges(period, controller.signal)
      .catch((): Result => ({ period, error: LOAD_ERROR, field: null }))
      .then((loaded) => {
        if (!controller.signal.aborted) setResult(loaded);
      });
    return () => controller.abort();
  }, [from, to, attempt, shown]);

  const changes = result && "changes" in result ? result.changes : null;
  useEffect(() => {
    if (!changes) return;
    const differs = [changes.from, changes.to].some((day) => {
      const point = points.find((p) => p.snapshotDate === day.date);
      return point?.patrimonio !== day.patrimonio || point.deuda !== day.deuda;
    });
    if (differs) onOutdated();
    // Once per answer: `points` changing is the effect of asking.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changes]);

  if (points.length === 0) return null;

  const loading =
    !!from && (result?.period.from !== from || result.period.to !== to);
  const dates = draft ?? { from: from ?? "", to: to ?? "" };
  // Editing a date hides the refusal of the previous one, not a failed load.
  const failure =
    !loading && result && "error" in result && !(draft && result.field)
      ? result
      : null;
  const error = formError?.message ?? failure?.error ?? null;
  const badField = (formError ?? failure)?.field ?? null;

  // A failed answer is dropped, so asking for the same dates shows "Cargando…".
  const ask = () => {
    setResult((shown) => (shown && "error" in shown ? null : shown));
    setAttempt((n) => n + 1);
  };

  const choosePreset = (label: string) => {
    setChoice(label);
    setDraft(null);
    setFormError(null);
    ask();
  };

  const applyDates = (event: FormEvent) => {
    event.preventDefault();
    if (!dates.from || !dates.to) {
      setFormError({
        message: "Completa las dos fechas.",
        field: dates.from ? "to" : "from",
      });
    } else if (dates.from >= dates.to) {
      setFormError({
        message: "“Hasta” debe ser posterior a “Desde”.",
        field: "to",
      });
    } else {
      setFormError(null);
      setChoice(dates);
      setDraft(null);
      ask();
    }
  };

  const errorId = `${id}-error`;
  const dateField = (name: "from" | "to", label: string) => (
    <div className="min-w-40 grow sm:grow-0">
      <label
        htmlFor={`${id}-${name}`}
        className="mb-1 block text-xs text-muted-foreground"
      >
        {label}
      </label>
      <Input
        id={`${id}-${name}`}
        type="date"
        className="dark:scheme-dark"
        min={first}
        max={last}
        value={dates[name]}
        aria-invalid={badField === name || undefined}
        aria-describedby={badField === name ? errorId : undefined}
        onChange={(event) => {
          setDraft({ ...dates, [name]: event.target.value });
          setFormError(null);
        }}
      />
    </div>
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h3>¿Qué movió mi patrimonio?</h3>
        </CardTitle>
        <CardDescription>
          Los productos que explican el cambio de tu ahorro neto (patrimonio
          menos deuda)
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {presets.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Se necesitan al menos dos días con saldos por producto para
            comparar. Por ahora hay uno, el {formatPlainDateEs(first)}.
          </p>
        ) : (
          <>
            <div className="space-y-3">
              <div
                role="group"
                aria-label="Período"
                className="flex flex-wrap gap-2"
              >
                {presets.map(({ label }) => (
                  <Button
                    key={label}
                    type="button"
                    size="sm"
                    variant={preset?.label === label ? "default" : "outline"}
                    aria-pressed={preset?.label === label}
                    onClick={() => choosePreset(label)}
                  >
                    {label}
                  </Button>
                ))}
              </div>
              {/* The server explains a date it refuses, so the browser's own
                  validation bubble stays out of the way. */}
              <form
                noValidate
                onSubmit={applyDates}
                aria-label="Fechas exactas"
                className="flex flex-wrap items-end gap-2"
              >
                {dateField("from", "Desde")}
                {dateField("to", "Hasta")}
                <Button type="submit" variant="outline">
                  Comparar
                </Button>
              </form>
              <p
                id={errorId}
                role="alert"
                className="text-sm text-red-700 dark:text-red-400"
              >
                {error}
              </p>
            </div>
            <div role="status" className="space-y-1">
              {loading ? (
                <p className="text-sm text-muted-foreground">Cargando…</p>
              ) : (
                changes && !error && (
                  <Summary changes={changes} asked={result!.period} />
                )
              )}
            </div>
            {changes && !loading && !error && <Breakdown changes={changes} />}
          </>
        )}
      </CardContent>
    </Card>
  );
}
