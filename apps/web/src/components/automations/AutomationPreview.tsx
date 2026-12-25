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
import { Button } from "@/components/ui/button";
import { LoadError } from "@/components/ui/load-error";
import { SearchInput } from "@/components/ui/search-input";
import {
  ACTION_KEYS,
  type AutomationDefinition,
  type AutomationPreviewResult,
} from "@/lib/automations";
import { ACTION_CHIP_LABELS } from "@/lib/automations/form";
import {
  REASON_SHORT,
  describeActionSummary,
  outcomeTitle,
  priorityToWin,
} from "@/lib/automations/explain";
import { isListOf, withTimeout } from "@/lib/api-json";
import { descriptionTitle } from "@/lib/transaction-search";
import { useDebouncedValue } from "@/lib/use-debounced-value";
import { usePreviewSearch } from "@/lib/use-preview-search";
import { cn, formatAmount, formatPlainDateEs } from "@/lib/utils";
import { plural } from "./shared";

/** How long the builder must hold still before the preview refetches. */
const PREVIEW_DEBOUNCE_MS = 400;

const PREVIEW_ERROR = "No se pudo calcular la vista previa";

type PreviewState =
  | { status: "idle" }
  | { status: "loading" }
  /** `key`/`q`: the request that failed, so a newer one reads as loading. */
  | { status: "error"; error: string; key: string; q: string }
  | { status: "done"; result: AutomationPreviewResult; q: string; key: string };

const isPreview = (result: AutomationPreviewResult | null) =>
  result !== null &&
  Number.isFinite(result.matchCount) &&
  Number.isFinite(result.wouldChangeCount) &&
  typeof result.actionSummary === "object" &&
  result.actionSummary !== null &&
  isListOf(result.sample, (row) => Array.isArray(row.outcomes));

export function AutomationPreview({
  definition,
  selfId,
  disabled = false,
  onRaisePriority,
}: {
  /** The valid definition to preview, or null while the form has issues. */
  definition: AutomationDefinition | null;
  /** The automation being edited, so its stored version is left out. */
  selfId?: string;
  /** The edited automation is switched off: the numbers are what it would do
   *  once enabled, and say so. */
  disabled?: boolean;
  /** Set the form's priority (the "Subir prioridad" button). */
  onRaisePriority: (priority: number) => void;
}) {
  const key = definition ? JSON.stringify(definition) : "";
  const debouncedKey = useDebouncedValue(key, PREVIEW_DEBOUNCE_MS);
  const [state, setState] = useState<PreviewState>({ status: "idle" });
  const [attempt, setAttempt] = useState(0);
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
      signal: withTimeout(controller.signal),
    })
      .then(async (res) => {
        const body = await res.json();
        if (controller.signal.aborted) return;
        if (res.ok && isPreview(body)) {
          setState({ status: "done", result: body, q, key: debouncedKey });
          return;
        }
        // A 503 carries a Spanish reason (the preview took too long).
        const reason = res.status === 503 && typeof body?.error === "string" ? body.error : null;
        setState({ status: "error", error: reason ?? PREVIEW_ERROR, key: debouncedKey, q });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setState({ status: "error", error: PREVIEW_ERROR, key: debouncedKey, q });
        }
      });
    return () => controller.abort();
  }, [debouncedKey, q, selfId, attempt]);

  const outdated = state.status === "done" && (state.key !== key || stale);
  // A failed preview gives way to "Calculando..." once a newer request is due.
  const errorShown =
    state.status === "error" && state.key === key && state.q === q && search.trim() === q;

  return (
    <section className="space-y-3 rounded-md border bg-muted/30 p-4" aria-live="polite">
      <div>
        <h3 className="text-sm font-medium">Vista previa</h3>
        {disabled && (
          <p role="note" className="mb-1 text-sm text-amber-700 dark:text-amber-400">
            Está desactivada: no cambiará ninguna transacción mientras siga así. Abajo ves lo
            que haría al activarla.
          </p>
        )}
        {!definition ? (
          <p className="text-sm text-muted-foreground">
            Completa las condiciones y al menos una acción para ver qué transacciones
            coinciden.
          </p>
        ) : state.status === "done" ? (
          <p className="text-sm text-muted-foreground">
            {disabled
              ? state.q
                ? "Al activarla, con la búsqueda: "
                : "Al activarla: "
              : state.q
                ? "Con la búsqueda: "
                : ""}
            {plural(state.result.matchCount, "transacción coincide", "transacciones coinciden")}
            , {plural(state.result.wouldChangeCount, "cambiaría", "cambiarían")}.
          </p>
        ) : state.status === "error" && errorShown ? (
          <LoadError
            onRetry={() => {
              setState({ status: "loading" });
              setAttempt((n) => n + 1);
            }}
          >
            {state.error}
          </LoadError>
        ) : (
          <p className="text-sm text-muted-foreground">Calculando...</p>
        )}
      </div>

      {definition && state.status === "done" && state.result.matchCount > 0 && (
        <ActionLines
          result={state.result}
          priority={definition.priority}
          dimmed={outdated}
          onRaisePriority={onRaisePriority}
        />
      )}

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
                    <span className="flex flex-wrap gap-1">
                      {row.outcomes.map((outcome) =>
                        outcome.pending ? (
                          <Badge key={outcome.action} variant="secondary" title="Cambiaría">
                            {ACTION_CHIP_LABELS[outcome.action]}
                          </Badge>
                        ) : (
                          <Badge
                            key={outcome.action}
                            variant="outline"
                            className="font-normal text-muted-foreground line-through decoration-muted-foreground/50"
                            title={outcomeTitle(outcome)}
                          >
                            {ACTION_CHIP_LABELS[outcome.action]}: {REASON_SHORT[outcome.reason]}
                          </Badge>
                        )
                      )}
                    </span>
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

/** One line per action over every match, and the button that raises the
 *  priority above whatever outranks it. */
function ActionLines({
  result,
  priority,
  dimmed,
  onRaisePriority,
}: {
  result: AutomationPreviewResult;
  priority: number;
  dimmed: boolean;
  onRaisePriority: (priority: number) => void;
}) {
  const target = priorityToWin(result.actionSummary, priority);
  return (
    <div className={cn("space-y-2", dimmed && "opacity-60")}>
      <ul className="space-y-0.5 text-sm">
        {ACTION_KEYS.map((key) => {
          const summary = result.actionSummary[key];
          return summary ? <li key={key}>{describeActionSummary(key, summary)}</li> : null;
        })}
      </ul>
      {target !== null && (
        <Button type="button" size="sm" variant="outline" onClick={() => onRaisePriority(target)}>
          Subir prioridad a {target.toLocaleString("es-CL")}
        </Button>
      )}
    </div>
  );
}
