"use client";

// "Gastos por categoría" (or by rubro) on the product and institution pages: the scope's
// spending per category over the card's time window, as a donut or as monthly
// stacked bars (GET /api/categories/spend). A product keeps its own currency;
// an institution's products are summed in CLP. A slice, legend row or bar
// segment opens Gastos filtered to that category or rubro within the same scope.

import { useState } from "react";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { TimeRangeControl } from "@/components/charts/time-range-control";
import { rangeDayWindow, type XAxisRange } from "@/components/charts/x-axis-range";
import { CategoryDonut } from "@/components/charts/category-donut";
import { CategoryStackedBars } from "@/components/charts/category-stacked-bars";
import { LoadError } from "@/components/ui/load-error";
import { useCategorySpend } from "@/components/charts/use-category-spend";
import { SpendBreakdownNote } from "@/components/charts/spend-breakdown";
import {
  RubroCoverageNote,
  SpendDimensionToggle,
} from "@/components/charts/spend-dimension";
import {
  isNetOfRefunds,
  monthWindow,
  spendExpensesHref,
  type SpendDimension,
} from "@/lib/category-spend";
import { cn } from "@/lib/utils";

type View = "total" | "month";

/** One product, or every product of one institution (by slug). */
export type CategorySpendScope = { productId: string } | { institution: string };

const INITIAL_RANGE: XAxisRange = { kind: "days", days: 90 };

export function CategorySpendCard({ scope }: { scope: CategorySpendScope }) {
  const [range, setRange] = useState<XAxisRange>(INITIAL_RANGE);
  const [view, setView] = useState<View>("total");
  const [dimension, setDimension] = useState<SpendDimension>("category");

  // The control offers no "Todo", so every range it sets has a day window.
  const { from, to } = rangeDayWindow(range) ?? rangeDayWindow(INITIAL_RANGE)!;
  const scopeParams: { productId?: string; institution?: string } =
    "productId" in scope
      ? { productId: scope.productId }
      : { institution: scope.institution };
  const params = new URLSearchParams({ from, to, groupBy: "month" });
  if (scopeParams.productId) params.set("productId", scopeParams.productId);
  if (scopeParams.institution) params.set("institution", scopeParams.institution);
  if (dimension === "rubro") params.set("dimension", dimension);
  const query = params.toString();
  const { data, error, stale, refreshing, retry } = useCategorySpend(query, 0, { keepPrevious: true });

  // While another dimension loads, the chart still shows the last one.
  const shownDimension = data?.dimension ?? dimension;
  const hrefFor = (key: string | null) =>
    spendExpensesHref(shownDimension, key, { from, to, ...scopeParams });
  // A bar segment narrows to its month, kept inside the card's window.
  const monthHrefFor = (key: string | null, month: string) => {
    const bounds = monthWindow(month);
    return spendExpensesHref(shownDimension, key, {
      from: bounds.from < from ? from : bounds.from,
      to: bounds.to > to ? to : bounds.to,
      ...scopeParams,
    });
  };

  const noun = dimension === "rubro" ? "rubro" : "categoría";

  return (
    <Card>
      <CardHeader>
        <CardTitle>Gastos por {noun}</CardTitle>
        <CardDescription>
          {"productId" in scope
            ? `Lo gastado con este producto en cada ${noun}, sin transferencias internas`
            : `Lo gastado con los productos de esta institución en cada ${noun}, en CLP y sin transferencias internas`}
        </CardDescription>
        <CardAction className="flex flex-wrap items-center justify-end gap-2">
          <div className="flex items-center gap-2 text-xs" role="group" aria-label="Vista">
            <button
              type="button"
              onClick={() => setView("total")}
              aria-pressed={view === "total"}
              className={cn(view === "total" ? "font-medium" : "text-muted-foreground")}
            >
              Total
            </button>
            <Switch
              checked={view === "month"}
              onCheckedChange={(checked) => setView(checked ? "month" : "total")}
              aria-label="Ver por mes"
            />
            <button
              type="button"
              onClick={() => setView("month")}
              aria-pressed={view === "month"}
              className={cn(view === "month" ? "font-medium" : "text-muted-foreground")}
            >
              Por mes
            </button>
          </div>
          <TimeRangeControl control={{ range, setRange }} />
        </CardAction>
      </CardHeader>
      <CardContent
        aria-busy={stale}
        className={cn("transition-opacity duration-200", stale && "opacity-60")}
      >
        <SpendDimensionToggle
          value={dimension}
          onChange={setDimension}
          available={data?.hasRubro ?? false}
        />
        {error ? (
          <LoadError retrying={refreshing} onRetry={retry}>
            No se pudieron cargar los gastos.
          </LoadError>
        ) : !data ? (
          <p className="text-sm text-muted-foreground">Cargando...</p>
        ) : view === "total" ? (
          <CategoryDonut
            categories={data.categories}
            total={data.total}
            currency={data.currency}
            hrefFor={hrefFor}
            net={isNetOfRefunds(data)}
          />
        ) : (
          <CategoryStackedBars
            groups={data.groups ?? []}
            currency={data.currency}
            hrefFor={monthHrefFor}
          />
        )}
        {data && (
          <SpendBreakdownNote
            parts={view === "total" ? [data] : (data.groups ?? [])}
            dimension={shownDimension}
            currency={data.currency}
            byMonth={view === "month"}
          />
        )}
        {data && <RubroCoverageNote data={data} />}
        {data && data.unconvertedCount > 0 && (
          <p className="mt-3 text-xs text-muted-foreground">
            {data.unconvertedCount === 1
              ? "1 gasto en una moneda sin tipo de cambio no se incluye."
              : `${data.unconvertedCount} gastos en monedas sin tipo de cambio no se incluyen.`}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
