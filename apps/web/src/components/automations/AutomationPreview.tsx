"use client";

// The editor's live preview: once the definition is valid and typing pauses,
// POST /api/automations/preview answers how many rows the conditions match,
// how many an action would change (only empty fields are filled), and the
// newest matches with the actions pending on each.

import { useEffect, useState } from "react";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { SearchInput } from "@/components/ui/search-input";
import type { AutomationDefinition, AutomationPreviewResult } from "@/lib/automations";
import { ACTION_CHIP_LABELS } from "@/lib/automations/form";
import { descriptionTitle } from "@/lib/transaction-search";
import { useDebouncedValue } from "@/lib/use-debounced-value";
import { usePreviewSearch } from "@/lib/use-preview-search";
import { cn, formatAmount, formatPlainDateEs } from "@/lib/utils";
import { plural } from "./shared";

/** How long the builder must hold still before the preview refetches. */
const PREVIEW_DEBOUNCE_MS = 400;

type PreviewState =
  | { status: "idle" }
  | { status: "loading" }
  /** `key`/`q`: the request that failed, so a newer one reads as loading. */
  | { status: "error"; error: string; key: string; q: string }
  | { status: "done"; result: AutomationPreviewResult; q: string; key: string };

export function AutomationPreview({
  definition,
  selfId,
}: {
  /** The valid definition to preview, or null while the form has issues. */
  definition: AutomationDefinition | null;
  /** The automation being edited, so its stored version is left out. */
  selfId?: string;
}) {
  const key = definition ? JSON.stringify(definition) : "";
  const debouncedKey = useDebouncedValue(key, PREVIEW_DEBOUNCE_MS);
  const [state, setState] = useState<PreviewState>({ status: "idle" });
  const { search, setSearch, q, stale, showSearch } = usePreviewSearch(
    state.status === "done" ? { q: state.q, total: state.result.matchCount } : null
  );

  useEffect(() => {
    if (!debouncedKey) return;
    const controller = new AbortController();
    fetch("/api/automations/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        definition: JSON.parse(debouncedKey),
        ...(selfId ? { selfId } : {}),
        ...(q ? { search: q } : {}),
      }),
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) {
          // A 503 carries a Spanish reason (the preview took too long).
          const body = await res.json().catch(() => null);
          throw new Error(res.status === 503 && body?.error ? body.error : "failed");
        }
        const result: AutomationPreviewResult = await res.json();
        setState({ status: "done", result, q, key: debouncedKey });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          const reason = error instanceof Error && error.message !== "failed" ? error.message : null;
          setState({
            status: "error",
            error: reason ?? "No se pudo calcular la vista previa",
            key: debouncedKey,
            q,
          });
        }
      });
    return () => controller.abort();
  }, [debouncedKey, q, selfId]);

  const outdated = state.status === "done" && (state.key !== key || stale);
  // A failed preview gives way to "Calculando..." once a newer request is due.
  const errorShown =
    state.status === "error" && state.key === key && state.q === q && search.trim() === q;

  return (
    <section className="space-y-3 rounded-md border bg-muted/30 p-4" aria-live="polite">
      <div>
        <h3 className="text-sm font-medium">Vista previa</h3>
        {!definition ? (
          <p className="text-sm text-muted-foreground">
            Completa las condiciones y al menos una acción para ver qué transacciones
            coinciden.
          </p>
        ) : state.status === "done" ? (
          <p className="text-sm text-muted-foreground">
            {state.q ? "Con la búsqueda: " : ""}
            {plural(state.result.matchCount, "transacción coincide", "transacciones coinciden")}
            , {plural(state.result.wouldChangeCount, "cambiaría", "cambiarían")}.
          </p>
        ) : state.status === "error" && errorShown ? (
          <p className="text-sm text-destructive">{state.error}</p>
        ) : (
          <p className="text-sm text-muted-foreground">Calculando...</p>
        )}
      </div>

      {definition && showSearch && (
        <SearchInput
          className="w-full sm:max-w-xs"
          inputClassName="h-8 text-sm"
          aria-label="Buscar en las coincidencias por descripción"
          value={search}
          onValueChange={setSearch}
          loading={stale}
        />
      )}

      {definition && state.status === "done" && state.result.sample.length > 0 && (
        <div
          aria-busy={outdated}
          className={cn("transition-opacity duration-200", outdated && "opacity-60")}
        >
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Fecha</TableHead>
                <TableHead>Descripción</TableHead>
                <TableHead>Producto</TableHead>
                <TableHead className="text-right">Monto</TableHead>
                <TableHead>Cambiaría</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {state.result.sample.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="whitespace-nowrap text-muted-foreground">
                    {formatPlainDateEs(row.date)}
                  </TableCell>
                  <TableCell
                    className="max-w-64 truncate"
                    title={descriptionTitle(row.displayDescription, row.description)}
                  >
                    {row.displayDescription}
                  </TableCell>
                  <TableCell className="max-w-40 truncate text-muted-foreground">
                    {row.productName}
                  </TableCell>
                  <TableCell className="text-right whitespace-nowrap tabular-nums">
                    {formatAmount(row.currency, row.amount)}
                  </TableCell>
                  <TableCell>
                    {row.pendingActions.length === 0 ? (
                      <span className="text-xs text-muted-foreground">Nada</span>
                    ) : (
                      <span className="flex flex-wrap gap-1">
                        {row.pendingActions.map((action) => (
                          <Badge key={action} variant="secondary">
                            {ACTION_CHIP_LABELS[action]}
                          </Badge>
                        ))}
                      </span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {state.result.matchCount > state.result.sample.length && (
            <p className="mt-2 text-xs text-muted-foreground">
              Se muestran las {state.result.sample.length} más recientes.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
