"use client";

// The rubro filter's picker: the rubro tree of the automation builder plus
// "Sin rubro". Its values are those of the `rubro` param (lib/rubro-filter).

import { startTransition, useEffect, useOptimistic, useState } from "react";
import { MultiSelect } from "@/components/automations/MultiSelect";
import { useRubroTree } from "@/components/automations/use-rubro-tree";
import { NO_RUBRO_NAME } from "@/lib/category-spend";
import {
  groupSlugOf,
  groupToken,
  type MerchantCategoryCatalog,
} from "@/lib/merchant-category";
import { NO_RUBRO_PARAM, rubroFilterParts } from "@/lib/rubro-filter";

/** GET /api/merchant-categories; `catalog` is null until it arrives. */
export function useMerchantCategoryCatalog(): {
  catalog: MerchantCategoryCatalog | null;
  error: boolean;
} {
  const [catalog, setCatalog] = useState<MerchantCategoryCatalog | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/merchant-categories", { signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error("failed");
        return res.json();
      })
      .then(setCatalog)
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, []);
  return { catalog, error };
}

export function RubroFilter({
  catalog,
  value,
  onChange,
  className,
}: {
  catalog: MerchantCategoryCatalog;
  value: readonly string[];
  /** Writes the filter (a navigation, when it lives in the URL). */
  onChange: (values: string[]) => void;
  className?: string;
}) {
  const { tree, choices, groupOf } = useRubroTree(catalog);
  // Ticks show at once, so a second one before the URL changes adds to them.
  const [shown, setShown] = useOptimistic(value);
  const parts = rubroFilterParts(shown);
  const groups = new Set(parts.groups);
  // A URL can carry values the catalog lacks; listed, they show and untick.
  const listed = new Set(catalog.groups.map((g) => g.slug));
  const unlisted = [
    ...parts.codes
      .filter((code) => !groupOf.has(code))
      .map((code) => ({ value: code, label: `MCC ${code}` })),
    ...parts.groups
      .filter((slug) => !listed.has(slug))
      .map((slug) => ({ value: groupToken(slug), label: slug })),
  ];
  return (
    <MultiSelect
      aria-label="Filtrar por rubro"
      placeholder="Todos los rubros"
      className={className}
      tree={tree}
      options={[
        { value: NO_RUBRO_PARAM, label: NO_RUBRO_NAME },
        ...unlisted,
        ...choices,
      ]}
      value={shown.map((v) => (groups.has(v) ? groupToken(v) : v))}
      onChange={(next) => {
        const values = next.map((v) => groupSlugOf(v) ?? v);
        startTransition(() => {
          setShown(values);
          onChange(values);
        });
      }}
    />
  );
}
