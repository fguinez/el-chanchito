"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Pencil, Trash2 } from "lucide-react";
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { SortableTableHead } from "@/components/ui/sortable-table-head";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { LoadError } from "@/components/ui/load-error";
import { ApiError, getJson, isListOf } from "@/lib/api-json";
import { useSortableData } from "@/lib/use-sortable-data";
import { formatAmount } from "@/lib/utils";
import {
  SEVERITY_LABELS,
  StaleAsOf,
  StatusBadge,
  formatDateTimeEs,
  formatSignedAmount,
  isMonitor,
  type ApiAdjustment,
  type ApiMonitor,
  type HistoryPoint,
  type MonitorReference,
} from "@/components/monitors/shared";
import type { AdjustmentTotal } from "@/lib/monitors/adjustments";
import { AdjustmentsCard } from "@/components/monitors/AdjustmentsCard";
import { InstitutionLogo } from "@/components/institutions/institution-logo";
import { institutionLabel } from "@/lib/institution-labels";
import {
  InteractiveChart,
  useTimeSeriesChart,
} from "@/components/charts/interactive-chart";
import { TimeRangeControl } from "@/components/charts/time-range-control";
import { dayStartMs, rangeQuery } from "@/components/charts/x-axis-range";

interface MonitorDetail extends ApiMonitor {
  adjustments: ApiAdjustment[];
  adjustmentTotals: AdjustmentTotal[];
  history: HistoryPoint[];
  references: MonitorReference[];
}

const isMonitorDetail = (body: MonitorDetail) =>
  isMonitor(body) &&
  isListOf(body.history, (point) => Array.isArray(point.thresholds)) &&
  [body.adjustments, body.adjustmentTotals, body.references].every(Array.isArray);

/** Recharts rows: the value plus one column per threshold severity. */
function buildChartData(history: HistoryPoint[]) {
  return history.map((point) => ({
    t: dayStartMs(point.date),
    Valor: point.value,
    Alerta:
      point.thresholds.find((t) => t.severity === "alert")?.value ?? null,
    Advertencia:
      point.thresholds.find((t) => t.severity === "warning")?.value ?? null,
  }));
}

type ReferenceSortKey = "referencia" | "producto" | "valor" | "al";

export default function MonitorDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();

  const [monitor, setMonitor] = useState<MonitorDetail | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const chart = useTimeSeriesChart({ kind: "days", days: 30 });
  // Bumped after each variación write: refetch with the last loaded range.
  const [reloadKey, setReloadKey] = useState(0);
  const lastQuery = useRef<string | null>(null);
  const handledReload = useRef(0);

  // Dragged ("custom") windows only re-frame the already-loaded history; the
  // API is queried again when a preset or exact date range is picked, or
  // when a variación changes the thresholds.
  const query = rangeQuery(chart.x.range);
  useEffect(() => {
    // A reload counts as handled only once its data lands, so a drag that
    // cancels the fetch mid-flight still refetches on the next run.
    const reload = reloadKey !== handledReload.current;
    const fetchQuery = query ?? (reload ? lastQuery.current : null);
    if (fetchQuery == null) {
      // A dragged window re-frames the loaded data; also drop any in-flight
      // fetch's loading state, since its cleanup cancelled the updates.
      setHistoryLoading(false);
      return;
    }
    lastQuery.current = fetchQuery;
    let cancelled = false;
    setHistoryLoading(true);
    getJson<MonitorDetail>(`/api/monitors/${id}?${fetchQuery}`, isMonitorDetail)
      .then((data) => {
        if (cancelled) return;
        handledReload.current = reloadKey;
        setMonitor(data);
        setError(null);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        if (reason instanceof ApiError && reason.status === 404) {
          setNotFound(true);
        }
        setError(reason);
      })
      .finally(() => {
        if (!cancelled) setHistoryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [id, query, reloadKey]);

  // Client-side sorting for the references table (one table on the page).
  const getReferenceValue = useCallback(
    (ref: MonitorReference, key: ReferenceSortKey): string | number | null => {
      switch (key) {
        case "referencia":
          // The mono-rendered slug (institution:product:field).
          return `${ref.institutionSlug ?? "?"}:${ref.productSlug ?? "?"}:${ref.field}`;
        case "producto":
          return ref.name;
        case "valor":
          // The monitor-currency value, so mixed currencies sort together; an
          // unconvertible foreign amount sorts as no data.
          return ref.converted ? ref.monitorValue : ref.latestValue;
        case "al":
          return ref.balanceAsOf; // ISO strings sort correctly as strings.
      }
    },
    []
  );
  const {
    sorted: sortedReferences,
    sort: referenceSort,
    toggleSort: toggleReferenceSort,
  } = useSortableData(monitor?.references ?? [], getReferenceValue);
  // Bridge the generic header's string key to our typed key union.
  const handleReferenceSort = (key: string) =>
    toggleReferenceSort(key as ReferenceSortKey);

  async function handleDelete() {
    if (
      !window.confirm(
        "¿Eliminar este monitor? Esta acción no se puede deshacer."
      )
    ) {
      return;
    }
    try {
      const res = await fetch(`/api/monitors/${id}`, { method: "DELETE" });
      if (!res.ok) throw new Error("failed");
      router.push("/monitors");
    } catch {
      setActionError("No se pudo eliminar el monitor.");
    }
  }

  if (notFound) {
    return (
      <div className="space-y-6">
        <h2 className="text-2xl font-bold">Monitor</h2>
        <p className="text-muted-foreground">Monitor no encontrado.</p>
        <Button asChild variant="outline" size="sm">
          <Link href="/monitors">Volver a Monitores</Link>
        </Button>
      </div>
    );
  }
  if (error != null && !monitor) {
    return (
      <div className="space-y-6">
        <h2 className="text-2xl font-bold">Monitor</h2>
        <LoadError
          error={error}
          retrying={historyLoading}
          onRetry={() => setReloadKey((n) => n + 1)}
        >
          No se pudo cargar el monitor.
        </LoadError>
      </div>
    );
  }
  if (!monitor) {
    return (
      <div className="space-y-6">
        <h2 className="text-2xl font-bold">Monitor</h2>
        <p className="text-muted-foreground">Cargando...</p>
      </div>
    );
  }

  const { evaluation } = monitor;
  const hasWarningThreshold = monitor.thresholds.some(
    (t) => t.severity === "warning"
  );
  const chartData = buildChartData(monitor.history);
  const showMargin = monitor.display.show_margin && evaluation.margin != null;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-full flex-1 basis-36 wrap-break-word">
          <h2 className="flex flex-wrap items-center gap-2 text-2xl font-bold">
            <span className="min-w-0">{monitor.name}</span>
            <StatusBadge status={evaluation.status} />
            {!monitor.isActive && <Badge variant="outline">Inactivo</Badge>}
            <Badge variant="secondary">{monitor.currency}</Badge>
          </h2>
          {monitor.description && (
            <p className="text-sm text-muted-foreground">
              {monitor.description}
            </p>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button asChild variant="outline" size="sm">
            <Link href={`/monitors/${monitor.id}/edit`}>
              <Pencil className="h-4 w-4" />
              Editar
            </Link>
          </Button>
          <Button variant="destructive" size="sm" onClick={handleDelete}>
            <Trash2 className="h-4 w-4" />
            Eliminar
          </Button>
        </div>
      </div>

      {actionError && (
        <p role="alert" className="text-sm text-destructive">
          {actionError}
        </p>
      )}

      {error != null && (
        <LoadError
          error={error}
          retrying={historyLoading}
          onRetry={() => setReloadKey((n) => n + 1)}
        >
          No se pudo actualizar el monitor; lo que ves puede estar desactualizado.
        </LoadError>
      )}

      {/* Current state */}
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Valor actual</CardDescription>
            <CardTitle className="text-2xl tabular-nums">
              {evaluation.value != null ? (
                formatAmount(monitor.currency, evaluation.value)
              ) : (
                <span className="text-muted-foreground">sin dato</span>
              )}
            </CardTitle>
            <StaleAsOf staleAsOf={evaluation.staleAsOf} />
          </CardHeader>
        </Card>
        {evaluation.thresholds.map((t) => (
          <Card key={t.severity}>
            <CardHeader className="pb-2">
              <CardDescription>
                Umbral de {SEVERITY_LABELS[t.severity]} hoy
              </CardDescription>
              <CardTitle className="text-2xl tabular-nums">
                {t.value != null ? (
                  formatAmount(monitor.currency, t.value)
                ) : (
                  <span className="text-muted-foreground">sin dato</span>
                )}
              </CardTitle>
              {t.value != null && t.adjustment !== 0 && (
                <p className="text-xs text-muted-foreground tabular-nums">
                  incluye variaciones{" "}
                  {formatSignedAmount(monitor.currency, t.adjustment)}
                </p>
              )}
            </CardHeader>
          </Card>
        ))}
        {showMargin && (
          <Card>
            <CardHeader className="pb-2">
              <CardDescription>Margen</CardDescription>
              <CardTitle className="text-2xl tabular-nums">
                {formatAmount(monitor.currency, evaluation.margin!)}
              </CardTitle>
              <p className="text-xs text-muted-foreground">
                antes de cruzar el umbral más cercano
              </p>
            </CardHeader>
          </Card>
        )}
      </div>

      {evaluation.status === "no_data" && evaluation.noDataReason && (
        <p className="text-sm text-muted-foreground">
          {evaluation.noDataReason}
        </p>
      )}

      {/* History chart (line) or big stat, per the monitor's display config */}
      {monitor.display.chart === "line" ? (
        <Card>
          <CardHeader>
            <CardTitle>Historial</CardTitle>
            <CardDescription>
              Valor de la expresión frente a sus umbrales, día a día
            </CardDescription>
            <CardAction>
              <TimeRangeControl control={chart.x} maxDays={365} />
            </CardAction>
          </CardHeader>
          <CardContent
            className={historyLoading ? "opacity-60 transition-opacity" : ""}
          >
            {chartData.some((p) => p.Valor != null) ? (
              <>
                <InteractiveChart {...chart.interactiveProps} height={350}>
                  <LineChart data={chartData}>
                    <CartesianGrid strokeDasharray="3 3" />
                    <XAxis {...chart.xAxisProps} />
                    <YAxis {...chart.yAxisProps} />
                    <Tooltip
                      formatter={(value) =>
                        formatAmount(monitor.currency, Number(value))
                      }
                      labelFormatter={chart.labelFormatter}
                    />
                    <Legend />
                    <Line
                      type="monotone"
                      dataKey="Valor"
                      stroke="#2563eb"
                      strokeWidth={2}
                      dot={false}
                      isAnimationActive={false}
                    />
                    <Line
                      type="monotone"
                      dataKey="Alerta"
                      stroke="#dc2626"
                      strokeWidth={1.5}
                      strokeDasharray="6 4"
                      dot={false}
                      isAnimationActive={false}
                    />
                    {hasWarningThreshold && (
                      <Line
                        type="monotone"
                        dataKey="Advertencia"
                        stroke="#d97706"
                        strokeWidth={1.5}
                        strokeDasharray="6 4"
                        dot={false}
                        isAnimationActive={false}
                      />
                    )}
                  </LineChart>
                </InteractiveChart>
                <p className="mt-2 text-xs text-muted-foreground">
                  Aproximación: los días pasados se convierten con los tipos de
                  cambio actuales.
                </p>
              </>
            ) : (
              <p className="text-muted-foreground">
                Sin historial en el rango seleccionado.
              </p>
            )}
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="space-y-2 text-center">
            <div className="text-5xl font-bold tabular-nums">
              {evaluation.value != null ? (
                formatAmount(monitor.currency, evaluation.value)
              ) : (
                <span className="text-muted-foreground">sin dato</span>
              )}
            </div>
            <div className="flex items-center justify-center gap-3">
              <StatusBadge status={evaluation.status} />
              {showMargin && (
                <span className="text-sm text-muted-foreground tabular-nums">
                  margen {formatAmount(monitor.currency, evaluation.margin!)}
                </span>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      <AdjustmentsCard
        monitorId={monitor.id}
        currency={monitor.currency}
        adjustments={monitor.adjustments}
        totals={monitor.adjustmentTotals}
        refreshing={historyLoading}
        onChanged={() => setReloadKey((key) => key + 1)}
      />

      {/* The stored equation, in display syntax */}
      <Card>
        <CardHeader>
          <CardTitle>Ecuación</CardTitle>
        </CardHeader>
        <CardContent>
          <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-sm whitespace-pre-wrap">
            {monitor.displayExpression}
            {monitor.thresholds.map(
              (t) =>
                `\n${t.comparator} ${t.displayExpression}   (${SEVERITY_LABELS[t.severity]})`
            )}
          </pre>
        </CardContent>
      </Card>

      {/* Referenced products */}
      <Card>
        <CardHeader>
          <CardTitle>Referencias</CardTitle>
          <CardDescription>
            Productos que participan en la ecuación
          </CardDescription>
        </CardHeader>
        <CardContent>
          {monitor.references.length === 0 ? (
            <p className="text-muted-foreground">
              La ecuación no referencia productos.
            </p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <SortableTableHead
                    label="Referencia"
                    columnKey="referencia"
                    active={referenceSort?.key === "referencia"}
                    direction={
                      referenceSort?.key === "referencia"
                        ? referenceSort.direction
                        : undefined
                    }
                    onSort={handleReferenceSort}
                  />
                  <SortableTableHead
                    label="Producto"
                    columnKey="producto"
                    active={referenceSort?.key === "producto"}
                    direction={
                      referenceSort?.key === "producto"
                        ? referenceSort.direction
                        : undefined
                    }
                    onSort={handleReferenceSort}
                  />
                  <SortableTableHead
                    label="Valor actual"
                    columnKey="valor"
                    align="right"
                    active={referenceSort?.key === "valor"}
                    direction={
                      referenceSort?.key === "valor"
                        ? referenceSort.direction
                        : undefined
                    }
                    onSort={handleReferenceSort}
                  />
                  <SortableTableHead
                    label="Al"
                    columnKey="al"
                    align="right"
                    active={referenceSort?.key === "al"}
                    direction={
                      referenceSort?.key === "al"
                        ? referenceSort.direction
                        : undefined
                    }
                    onSort={handleReferenceSort}
                  />
                  <TableHead></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sortedReferences.map((ref) => (
                  <TableRow
                    key={`${ref.productId}:${ref.field}`}
                    className="relative hover:bg-muted/40"
                  >
                    <TableCell className="font-mono text-xs">
                      {ref.institutionSlug ?? "?"}:{ref.productSlug ?? "?"}:
                      {ref.field}
                    </TableCell>
                    <TableCell>
                      {ref.name == null ? (
                        <span className="text-muted-foreground">
                          producto eliminado
                        </span>
                      ) : ref.institutionSlug != null &&
                        ref.productSlug != null ? (
                        <Link
                          href={`/institutions/${ref.institutionSlug}/${ref.productSlug}`}
                          className="inline-flex items-center gap-1.5 font-medium hover:text-primary after:absolute after:inset-0 after:content-['']"
                        >
                          {/* The cell names the product, not the institution. */}
                          <InstitutionLogo
                            slug={ref.institutionSlug}
                            name={institutionLabel(ref.institutionSlug)}
                            size="sm"
                          />
                          {ref.name}
                        </Link>
                      ) : (
                        ref.name
                      )}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {ref.latestValue != null && ref.currency != null ? (
                        formatAmount(ref.currency, ref.latestValue)
                      ) : (
                        <span className="text-muted-foreground">sin dato</span>
                      )}
                      {ref.converted && ref.monitorValue != null && (
                        <div className="text-xs text-muted-foreground">
                          ≈ {formatAmount(monitor.currency, ref.monitorValue)}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="text-right text-sm text-muted-foreground">
                      {ref.balanceAsOf ? formatDateTimeEs(ref.balanceAsOf) : "-"}
                    </TableCell>
                    <TableCell>
                      {ref.broken && (
                        <Badge variant="destructive">referencia rota</Badge>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
