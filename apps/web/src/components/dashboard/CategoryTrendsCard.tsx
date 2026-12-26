"use client";

// Inicio's "Gastos por categoría" (or by rubro): the five that spent the most
// this month so far next to the same days of last month, with the change (red
// when spending went up). A category opens its detail panel on Categorías, a
// rubro its own on Gastos > Rubros.

import { useState } from "react";
import Link from "next/link";
import { ArrowDown, ArrowUp } from "lucide-react";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { LoadError } from "@/components/ui/load-error";
import { useCategorySpend } from "@/components/charts/use-category-spend";
import { SpendBreakdownNote } from "@/components/charts/spend-breakdown";
import {
  RubroCoverageNote,
  SpendDimensionToggle,
} from "@/components/charts/spend-dimension";
import {
  REFUNDED_MESSAGE,
  categoryDetailHref,
  isNetOfRefunds,
  rubroDetailHref,
  type SpendDimension,
} from "@/lib/category-spend";
import {
  compareSpend,
  monthToDateWindows,
  percentChange,
  topThisMonth,
  trendKey,
  type MonthComparison,
} from "@/lib/category-trends";
import { cn, formatCLP, formatPercent } from "@/lib/utils";

const TOP_COUNT = 5;

export function CategoryTrendsCard() {
  // Fixed at mount, so a page left open past midnight keeps one window.
  const [windows] = useState(() => monthToDateWindows(new Date()));
  const [dimension, setDimension] = useState<SpendDimension>("category");
  const queryFor = (window: { from: string; to: string }) =>
    new URLSearchParams({ ...window, dimension }).toString();
  const current = useCategorySpend(queryFor(windows.current), 0, { keepPrevious: true });
  const previous = useCategorySpend(queryFor(windows.previous), 0, { keepPrevious: true });
  const stale = current.stale || previous.stale;
  const error = current.error || previous.error;
  const top =
    // Switching, one month can arrive before the other.
    current.data && current.data.dimension === previous.data?.dimension
      ? topThisMonth(
          compareSpend(current.data.categories, previous.data.categories),
          TOP_COUNT
        )
      : null;

  const rubro = dimension === "rubro";
  const hrefFor = (key: string | null) =>
    current.data?.dimension === "rubro" ? rubroDetailHref(key) : categoryDetailHref(key);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">
          Gastos por {rubro ? "rubro" : "categoría"}
        </CardTitle>
        <CardDescription>
          {rubro ? `Los ${TOP_COUNT} rubros` : `Las ${TOP_COUNT} categorías`} con más gasto este mes, contra los
          mismos días del mes anterior (CLP, sin
          transferencias internas y con las devoluciones descontadas).
        </CardDescription>
        <CardAction>
          <Button asChild variant="outline" size="sm">
            {rubro ? (
              <Link href="/expenses/rubros">Ver todos</Link>
            ) : (
              <Link href="/categories">Ver todas</Link>
            )}
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent
        aria-busy={stale}
        className={cn("transition-opacity duration-200", stale && "opacity-60")}
      >
        <SpendDimensionToggle
          value={dimension}
          onChange={setDimension}
          available={current.data?.hasRubro ?? false}
        />
        {error ? (
          <LoadError
            retrying={current.refreshing || previous.refreshing}
            onRetry={() => {
              current.retry();
              previous.retry();
            }}
          >
            No se pudieron cargar los gastos.
          </LoadError>
        ) : !top ? (
          <p className="text-sm text-muted-foreground">Cargando...</p>
        ) : top.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {current.data && isNetOfRefunds(current.data)
              ? REFUNDED_MESSAGE
              : "Todavía no hay gastos este mes."}
          </p>
        ) : (
          <ol className="space-y-0.5 text-sm">
            <li
              aria-hidden
              className="flex items-center gap-2 px-2 pb-1 text-xs text-muted-foreground"
            >
              <span className="flex-1">{rubro ? "Rubro" : "Categoría"}</span>
              <span className="w-28 text-right">Este mes</span>
              <span className="hidden w-28 text-right sm:inline">
                Mismo período anterior
              </span>
              <span className="w-20 text-right">Cambio</span>
            </li>
            {top.map((trend) => (
              <li key={trendKey(trend.categoryId)}>
                <Link
                  href={hrefFor(trend.categoryId)}
                  className="flex items-center gap-2 rounded-md px-2 py-1 hover:bg-muted"
                >
                  <span
                    aria-hidden
                    className="size-2.5 shrink-0 rounded-sm"
                    style={{ backgroundColor: trend.color }}
                  />
                  <span className="min-w-0 flex-1 truncate">{trend.name}</span>
                  <span className="w-28 text-right font-medium tabular-nums">
                    {formatCLP(Math.round(trend.thisMonth))}
                  </span>
                  <span className="hidden w-28 text-right tabular-nums text-muted-foreground sm:inline">
                    {formatCLP(Math.round(trend.lastMonth))}
                  </span>
                  <Change trend={trend} />
                </Link>
              </li>
            ))}
          </ol>
        )}
        {top && current.data && (
          <>
            <SpendBreakdownNote
              parts={[current.data]}
              dimension={current.data.dimension}
              currency={current.data.currency}
            />
            <RubroCoverageNote data={current.data} />
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** The change from last month; more spending reads red, less reads green. */
function Change({ trend }: { trend: MonthComparison }) {
  const change = percentChange(trend.thisMonth, trend.lastMonth);
  if (change === null) {
    return (
      <span className="w-20 text-right text-xs text-muted-foreground">Nuevo</span>
    );
  }
  const up = change > 0;
  const Icon = up ? ArrowUp : ArrowDown;
  const direction = change === 0 ? "Sin cambio" : up ? "Sube" : "Baja";
  return (
    <span
      className={cn(
        "inline-flex w-20 items-center justify-end gap-0.5 tabular-nums",
        change === 0
          ? "text-muted-foreground"
          : up
            ? "text-red-600"
            : "text-green-600"
      )}
    >
      {change !== 0 && <Icon className="size-3" aria-hidden />}
      <span className="sr-only">{direction} </span>
      {formatPercent(Math.abs(change))}
    </span>
  );
}
