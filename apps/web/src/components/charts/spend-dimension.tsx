"use client";

// What the spend charts share to switch between categories and rubros.

import { Button } from "@/components/ui/button";
import type { CategorySpendResponse, SpendDimension } from "@/lib/category-spend";
import { formatPercent } from "@/lib/utils";

const OPTIONS: { value: SpendDimension; label: string }[] = [
  { value: "category", label: "Categoría" },
  { value: "rubro", label: "Rubro" },
];

/** "Ver por: Categoría | Rubro". Hidden when `available` is false (no spend
 *  with a rubro), unless rubros are already on, so there is a way back. */
export function SpendDimensionToggle({
  value,
  onChange,
  available,
}: {
  value: SpendDimension;
  onChange: (dimension: SpendDimension) => void;
  available: boolean;
}) {
  if (!available && value === "category") return null;
  return (
    <div className="mb-4 flex items-center gap-1" role="group" aria-label="Ver por">
      <span aria-hidden className="mr-1 text-xs text-muted-foreground">
        Ver por
      </span>
      {OPTIONS.map((option) => (
        <Button
          key={option.value}
          type="button"
          variant={value === option.value ? "secondary" : "ghost"}
          size="xs"
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </Button>
      ))}
    </div>
  );
}

/** How much of the gross spend has a rubro, when only part of it does. */
export function RubroCoverageNote({
  data,
}: {
  data: Pick<CategorySpendResponse, "coverage">;
}) {
  const percent = data.coverage?.percent;
  if (percent == null || percent >= 100) return null;
  return (
    <p className="mt-3 text-xs text-muted-foreground">
      {/* Capped: 99,996% would round up to 100. */}
      Rubro disponible en {formatPercent(Math.min(percent, 99.99))} del gasto bruto.
    </p>
  );
}
