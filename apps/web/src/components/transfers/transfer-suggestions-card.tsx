"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Link2 } from "lucide-react";
import {
  Card,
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { LoadError } from "@/components/ui/load-error";
import { getJson, isListOf } from "@/lib/api-json";
import { formatCLP, formatPlainDateEs } from "@/lib/utils";
import { hrefWithSearchParam, TXN_PARAM } from "@/lib/transaction-selection";
import { descriptionTitle, searchTokens } from "@/lib/transaction-search";
import { InstitutionLogo } from "@/components/institutions/institution-logo";
import {
  SUGGESTIONS_ANCHOR,
  suggestionMatchesSearch,
  withoutSettled,
  type SuggestionProductLeg,
  type SuggestionTransactionLeg,
  type TransferSuggestion,
} from "@/lib/transfer-suggestions";

type Leg = SuggestionTransactionLeg | SuggestionProductLeg;

/** One leg: its product (linked to the product page) and, for a scraped row,
 *  the row itself (its display description; the original in the tooltip),
 *  which opens in the product's detail panel. */
function LegCell({ leg }: { leg: Leg }) {
  const productHref = `/institutions/${leg.institutionSlug}/${leg.productSlug}`;
  return (
    <>
      {/* TableCell is whitespace-nowrap, so the width cap and truncation
          live on these blocks, not on the cell. */}
      <Link
        href={productHref}
        className="block max-w-48 min-w-0 hover:underline sm:max-w-64"
        title={`${leg.institutionName} · ${leg.productName}`}
      >
        <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          <InstitutionLogo slug={leg.institutionSlug} size="sm" />
          <span className="truncate">{leg.institutionName}</span>
        </span>
        <span className="block truncate">{leg.productName}</span>
      </Link>
      {leg.transactionId === null ? (
        <span className="mt-1 block text-xs text-muted-foreground">
          Sin movimientos
        </span>
      ) : (
        <Link
          href={hrefWithSearchParam(productHref, "", TXN_PARAM, leg.transactionId)}
          className="mt-1 flex max-w-48 min-w-0 items-center gap-1 text-xs text-muted-foreground hover:underline sm:max-w-64"
          title={`${formatPlainDateEs(leg.date)} · ${descriptionTitle(
            leg.displayDescription,
            leg.description
          )}`}
        >
          <Link2 className="h-3 w-3 shrink-0" />
          <span className="min-w-0 truncate">
            {formatPlainDateEs(leg.date)} · {leg.displayDescription}
          </span>
        </Link>
      )}
    </>
  );
}

/** "transferencia de <origen> a <destino> por <monto>", naming the row for
 *  screen readers. */
function suggestionLabel(s: TransferSuggestion): string {
  return `transferencia de ${s.source.productName} a ${s.target.productName} por ${formatCLP(s.amount)}`;
}

/** The confirm or dismiss body for a suggestion. */
function confirmBody(s: TransferSuggestion) {
  return s.kind === "pair"
    ? {
        sourceTransactionId: s.source.transactionId,
        targetTransactionId: s.target.transactionId,
      }
    : {
        sourceTransactionId: s.source.transactionId,
        targetProductId: s.target.productId,
      };
}

function dismissBody(s: TransferSuggestion) {
  return {
    sourceTransactionId: s.source.transactionId,
    targetTransactionId: s.kind === "pair" ? s.target.transactionId : null,
  };
}

/**
 * "Sugeridas": rows that look like internal transfers (GET
 * /api/transfers/suggestions), each with its evidence and Confirmar /
 * Descartar. The load itself links the confident pairs (see pickAutoLinks);
 * the rest wait for the user. Hidden while there is nothing to suggest.
 * `reloadKey` refetches when the page's transfers change (a deleted or
 * unlinked transfer can bring a suggestion back); `onConfirmed` lets the page
 * reload its transfer lists, after a confirm or a load that linked some.
 * `search` (the page's search box) keeps the suggestions with each word in
 * one of their rows' original or displayed description.
 */
export function TransferSuggestionsCard({
  reloadKey,
  onConfirmed,
  search = "",
}: {
  reloadKey: number;
  onConfirmed: () => void;
  search?: string;
}) {
  const [suggestions, setSuggestions] = useState<TransferSuggestion[]>([]);
  /** What the last load threw, and which attempt it was. */
  const [failure, setFailure] = useState<{
    error: unknown;
    attempt: number;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const tokens = useMemo(() => searchTokens(search), [search]);

  // Read from the load effect without refetching each time the page renders
  // a new callback.
  const onConfirmedRef = useRef(onConfirmed);
  useEffect(() => {
    onConfirmedRef.current = onConfirmed;
  });

  useEffect(() => {
    const controller = new AbortController();
    getJson<{ suggestions: TransferSuggestion[]; autoLinked: string[] }>(
      "/api/transfers/suggestions",
      (body) =>
        isListOf(body.suggestions, (s) => Number.isFinite(s.amount)) &&
        Array.isArray(body.autoLinked),
      { signal: controller.signal }
    )
      .then((data) => {
        setSuggestions(data.suggestions);
        if (data.autoLinked.length > 0) onConfirmedRef.current();
        setFailure(null);
        // An error only makes sense next to a row that is still listed.
        const present = new Set(data.suggestions.map((s) => s.id));
        setErrors((previous) =>
          Object.fromEntries(
            Object.entries(previous).filter(([id]) => present.has(id))
          )
        );
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setFailure({ error, attempt });
      });
    return () => controller.abort();
  }, [reloadKey, attempt]);

  // A `#sugeridas` link (the transaction detail panel's hint) names a card
  // that only renders once the list has loaded: scroll to it then, once.
  const scrolledToHash = useRef(false);
  useEffect(() => {
    if (scrolledToHash.current || suggestions.length === 0) return;
    if (window.location.hash !== `#${SUGGESTIONS_ANCHOR}`) return;
    scrolledToHash.current = true;
    document.getElementById(SUGGESTIONS_ANCHOR)?.scrollIntoView();
  }, [suggestions]);

  const act = async (
    s: TransferSuggestion,
    action: "confirm" | "dismiss"
  ) => {
    setBusy(true);
    setErrors((previous) => {
      const next = { ...previous };
      delete next[s.id];
      return next;
    });
    try {
      const res = await fetch(`/api/transfers/suggestions/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action === "confirm" ? confirmBody(s) : dismissBody(s)),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setErrors((previous) => ({
          ...previous,
          [s.id]:
            data?.error ??
            (action === "confirm"
              ? "No se pudo confirmar la sugerencia"
              : "No se pudo descartar la sugerencia"),
        }));
        // A 400 or 409 usually means the rows changed (linked or deleted
        // elsewhere): reload so dead suggestions go away.
        setAttempt((n) => n + 1);
        return;
      }
      // Drop what this settled right away, so no stale sibling stays
      // clickable until the refetch lands.
      setSuggestions((previous) => withoutSettled(previous, s, action));
      if (action === "confirm") onConfirmed();
      setAttempt((n) => n + 1);
    } catch {
      setErrors((previous) => ({
        ...previous,
        [s.id]: "No se pudo conectar con el servidor",
      }));
    } finally {
      setBusy(false);
    }
  };

  if (failure) {
    return (
      <Card id={SUGGESTIONS_ANCHOR}>
        <CardHeader>
          <CardTitle>Sugeridas</CardTitle>
        </CardHeader>
        <CardContent>
          <LoadError
            error={failure.error}
            retrying={failure.attempt !== attempt}
            onRetry={() => setAttempt((n) => n + 1)}
          >
            No se pudieron cargar las sugerencias.
          </LoadError>
        </CardContent>
      </Card>
    );
  }
  if (suggestions.length === 0) return null;

  // A row with several possible partners shows once per partner; say so, so
  // the user knows to pick one (confirming it drops the others). Counted
  // before the search, which does not change the choice.
  const perSource = new Map<string, number>();
  for (const s of suggestions) {
    const id = s.source.transactionId;
    perSource.set(id, (perSource.get(id) ?? 0) + 1);
  }
  const shown = suggestions.filter((s) => suggestionMatchesSearch(tokens, s));

  return (
    <Card id={SUGGESTIONS_ANCHOR}>
      <CardHeader>
        <CardTitle>Sugeridas</CardTitle>
        <CardDescription>
          Cargos y abonos que parecen movimientos entre tus productos, de los
          últimos 90 días. Al confirmar se crea el movimiento resuelto y sus
          transacciones dejan de contar en Gastos e Ingresos. Los pares más
          claros se vinculan solos y aparecen como Automática
        </CardDescription>
      </CardHeader>
      <CardContent>
        {shown.length === 0 ? (
          <p className="text-muted-foreground">
            Sin resultados para «{search.trim()}».
          </p>
        ) : (
          <Table aria-label="Movimientos sugeridos">
            <TableHeader>
              <TableRow>
                <TableHead>Desde</TableHead>
                <TableHead>Hacia</TableHead>
                <TableHead className="text-right">Monto</TableHead>
                <TableHead>Evidencia</TableHead>
                <TableHead className="w-48"></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((s) => {
                const options = perSource.get(s.source.transactionId) ?? 1;
                return (
                  <TableRow key={s.id}>
                    <TableCell>
                      <LegCell leg={s.source} />
                    </TableCell>
                    <TableCell>
                      <LegCell leg={s.target} />
                    </TableCell>
                    <TableCell className="text-right font-medium">
                      {formatCLP(s.amount)}
                    </TableCell>
                    <TableCell>
                      <div className="flex max-w-56 min-w-0 flex-wrap gap-1 whitespace-normal sm:max-w-80">
                        {s.evidence.map((item) => (
                          <Badge
                            key={item}
                            variant="secondary"
                            className="whitespace-normal"
                          >
                            {item}
                          </Badge>
                        ))}
                      </div>
                      <span className="mt-1 block max-w-56 text-xs whitespace-normal text-muted-foreground sm:max-w-80">
                        Puntaje {s.score}
                        {options > 1 && ` · una de ${options} opciones para este cargo`}
                      </span>
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <Button
                          size="sm"
                          disabled={busy}
                          onClick={() => act(s, "confirm")}
                          aria-label={`Confirmar ${suggestionLabel(s)}`}
                        >
                          Confirmar
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => act(s, "dismiss")}
                          aria-label={`Descartar ${suggestionLabel(s)}`}
                        >
                          Descartar
                        </Button>
                      </div>
                      {errors[s.id] && (
                        <p className="mt-1 max-w-48 text-xs whitespace-normal text-destructive">
                          {errors[s.id]}
                        </p>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}
