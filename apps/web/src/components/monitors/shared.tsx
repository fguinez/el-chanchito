// Shared pieces of the Monitores pages: typed mirrors of the /api/monitors
// response shapes plus the status badge and small formatting helpers used by
// the list, detail, and builder views.

import { Badge } from "@/components/ui/badge";
import { isStale } from "@/lib/monitors/overview";
import { cn, formatAmount, formatDateTimeEs } from "@/lib/utils";
// Date/axis formatters are shared across features (Monitores, Instituciones).
export {
  formatDateEs,
  formatDateTimeEs,
  formatDayEs,
  formatAxisValue,
} from "@/lib/utils";

export type MonitorStatus = "ok" | "warning" | "breached" | "no_data";
export type ThresholdSeverity = "alert" | "warning";
export type Comparator = "<" | "<=" | ">" | ">=" | "=" | "!=";

export interface ThresholdEvaluation {
  severity: ThresholdSeverity;
  comparator: Comparator;
  value: number | null;
  margin: number | null;
  /** This threshold's shift from the variaciones, included in `value`. */
  adjustment: number;
}

export interface MonitorEvaluation {
  status: MonitorStatus;
  value: number | null;
  thresholds: ThresholdEvaluation[];
  /** Min across thresholds (nearest to crossing); null for =/!= or no_data. */
  margin: number | null;
  /** The alert threshold's variaciones shift (each threshold carries its
   *  own in `thresholds`; 0 if none). */
  adjustment: number;
  /** Oldest balanceAsOf among referenced products, ISO string. */
  staleAsOf: string | null;
  noDataReason: string | null;
}

export interface ApiThreshold {
  severity: ThresholdSeverity;
  comparator: Comparator;
  expression: string;
  displayExpression: string;
}

export interface MonitorDisplay {
  chart: "line" | "stat";
  show_margin: boolean;
}

export interface SparklinePoint {
  date: string;
  value: number | null;
  alertThreshold: number | null;
}

export interface ApiMonitor {
  id: string;
  name: string;
  description: string | null;
  currency: string;
  expression: string;
  displayExpression: string;
  thresholds: ApiThreshold[];
  display: MonitorDisplay;
  isActive: boolean;
  evaluation: MonitorEvaluation;
  sparkline?: SparklinePoint[];
}

/** What GET /api/monitors must hold to be drawn (see getJson). */
export function isMonitor(m: ApiMonitor): boolean {
  return Array.isArray(m.thresholds) && typeof m.evaluation.status === "string";
}

export interface HistoryPoint {
  date: string;
  value: number | null;
  status: MonitorStatus;
  margin: number | null;
  adjustment: number;
  thresholds: ThresholdEvaluation[];
}

/** A variación: a transaction the monitor ignores. From its date to the end
 *  of that month, every threshold shifts so the comparison reads as if it
 *  never happened (see GET /api/monitors/[id]/adjustments). */
export interface ApiAdjustment {
  id: string;
  monitorId: string;
  transactionId: string;
  createdAt: string;
  updatedAt: string;
  /** The transaction's display description, date and signed amount (in
   *  productCurrency). */
  description: string;
  /** The scraped (or manual) text, which the card's search also matches. */
  rawDescription: string;
  transactionDate: string;
  /** First day of the month it applies to; null = its date's month. */
  effectiveMonth: string | null;
  amount: number;
  productId: string;
  productName: string;
  productCurrency: string;
  institutionSlug: string;
  institutionName: string;
  /** The transaction was deleted: the variación no longer applies. */
  deleted: boolean;
  /** Whether the monitor (equation or a threshold) reads a field the
   *  transaction moves. */
  affects: boolean;
  /** Its own shift of the alert threshold right now, in the monitor
   *  currency; null without data. */
  effect: number | null;
  /** The month's shift through its day; null without data. */
  monthToDateEffect: number | null;
}

/** A transaction that can become a variación (GET .../candidates). */
export interface AdjustmentCandidate {
  id: string;
  description: string;
  transactionDate: string;
  amount: number;
  productId: string;
  productName: string;
  productCurrency: string;
  institutionSlug: string;
  institutionName: string;
  linked: boolean;
}

export interface MonitorReference {
  productId: string;
  institutionSlug: string | null;
  productSlug: string | null;
  field: string;
  name: string | null;
  currency: string | null;
  latestValue: number | null;
  /** The ref's value in the monitor currency, as the evaluation sums it. */
  monitorValue: number | null;
  /** Whether monitorValue is a conversion from the product currency. */
  converted: boolean;
  balanceAsOf: string | null;
  broken: boolean;
}

export const STATUS_LABELS: Record<MonitorStatus, string> = {
  ok: "OK",
  warning: "Advertencia",
  breached: "Alerta",
  no_data: "Sin datos",
};

export const SEVERITY_LABELS: Record<ThresholdSeverity, string> = {
  alert: "alerta",
  warning: "advertencia",
};

/** Colored status pill shared by the list, detail, and preview views. */
export function StatusBadge({
  status,
  className,
}: {
  status: MonitorStatus;
  className?: string;
}) {
  if (status === "breached") {
    return (
      <Badge variant="destructive" className={className}>
        {STATUS_LABELS.breached}
      </Badge>
    );
  }
  if (status === "warning") {
    return (
      <Badge
        variant="secondary"
        className={cn(
          "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200",
          className
        )}
      >
        {STATUS_LABELS.warning}
      </Badge>
    );
  }
  if (status === "no_data") {
    return (
      <Badge variant="outline" className={cn("text-muted-foreground", className)}>
        {STATUS_LABELS.no_data}
      </Badge>
    );
  }
  return (
    <Badge
      variant="outline"
      className={cn("border-green-200 text-green-700", className)}
    >
      {STATUS_LABELS.ok}
    </Badge>
  );
}

/** An amount with an explicit leading sign ("+$30.000", "-$50.000"), for
 *  adjustments, which can move thresholds either way. */
export function formatSignedAmount(currency: string, amount: number): string {
  const sign = amount > 0 ? "+" : amount < 0 ? "-" : "";
  return `${sign}${formatAmount(currency, Math.abs(amount))}`;
}

/** True when an expression (display or stored uuid form) references a
 *  product metric; used to warn about exact comparison on floats. */
export function referencesProduct(source: string): boolean {
  return /@\{|[a-z0-9][a-z0-9_-]*:[a-z0-9][a-z0-9_-]*:[a-z][a-z0-9_]*/.test(
    source
  );
}

/** "Datos al <fecha, hora>" for a monitor's oldest observation, in amber and
 *  flagged when older than STALE_AFTER_HOURS; nothing when there is none. */
export function StaleAsOf({
  staleAsOf,
  className,
}: {
  staleAsOf: string | null;
  className?: string;
}) {
  if (staleAsOf == null) return null;
  const stale = isStale(staleAsOf, new Date());
  return (
    <p
      className={cn(
        "text-xs",
        stale ? "text-amber-600" : "text-muted-foreground",
        className
      )}
    >
      Datos al {formatDateTimeEs(staleAsOf)}
      {stale && " (desactualizados)"}
    </p>
  );
}
