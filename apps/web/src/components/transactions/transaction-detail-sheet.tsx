"use client";

import Link from "next/link";
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Check, Copy } from "lucide-react";
import { KIND_INFO } from "@chanchito/product-model";
import { displayProductName } from "@/components/institutions/shared";
import { InstitutionLogo } from "@/components/institutions/institution-logo";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import {
  cn,
  formatAmount,
  formatPlainDateEs,
  formatTimestampEs,
} from "@/lib/utils";
import { LoadError } from "@/components/ui/load-error";
import { ApiError, getJson } from "@/lib/api-json";
import { OriginalAmountNote } from "./original-amount-note";
import { formatImpliedRate, originalAmountFrom } from "@/lib/original-amount";
import type { TransactionDetail } from "@/app/api/transactions/[id]/route";
import type { TransactionLocation } from "@/lib/transaction-location";
import { TransactionLocationField } from "@/components/transactions/transaction-location-field";
import { TransactionEditForm } from "@/components/transactions/transaction-edit-form";
import { TransactionNotesField } from "@/components/transactions/transaction-notes-field";
import { CategorySuggestionHint } from "@/components/transactions/category-suggestion-hint";
import { CATEGORY_PATH_SEPARATOR } from "@/lib/category-tree";
import { SUGGESTIONS_ANCHOR } from "@/lib/transfer-suggestions";
import { BILLING_STATUS_LABELS } from "@/lib/card-billing";
import { TransactionMerchantCategoryField } from "@/components/transactions/transaction-merchant-category-field";
import { PendingBadge } from "@/components/transactions/pending-badge";

type LoadResult =
  /** `stale`: why the last reload failed, if it did. */
  | { id: string; status: "ok"; data: TransactionDetail; stale?: unknown }
  | { id: string; status: "not_found" }
  | { id: string; status: "error"; error: unknown };

const isDetail = (body: TransactionDetail) =>
  Number.isFinite(body.amount) &&
  typeof body.product.slug === "string" &&
  typeof body.institution.slug === "string";

/**
 * Side panel with everything stored for one transaction, editable in place
 * (description, amount, dates, category, product, internal-transfer flag,
 * location and notes) and deletable. Open while `transactionId` is set;
 * `onClose` should clear it (the caller owns the id, e.g. in the URL).
 * `onChanged` tells the caller the row changed under the panel (an edit, a
 * delete, or a transfer link made or undone), so it can reload its list;
 * `onTransferChanged` is kept as an alias for callers that only cared about
 * transfer links.
 */
export function TransactionDetailSheet({
  transactionId,
  onClose,
  onChanged,
  onTransferChanged,
}: {
  transactionId: string | null;
  onClose: () => void;
  onChanged?: () => void;
  onTransferChanged?: () => void;
}) {
  const notifyChanged = onChanged ?? onTransferChanged;
  const [result, setResult] = useState<LoadResult | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [settledAttempt, setSettledAttempt] = useState(0);
  const retrying = settledAttempt !== attempt;

  useEffect(() => {
    if (!transactionId) return;
    const controller = new AbortController();
    getJson<TransactionDetail>(
      `/api/transactions/${encodeURIComponent(transactionId)}`,
      isDetail,
      { signal: controller.signal }
    )
      .then((data) => {
        if (controller.signal.aborted) return;
        setSettledAttempt(attempt);
        setResult({ id: transactionId, status: "ok", data });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setSettledAttempt(attempt);
        // A malformed id (400) cannot match any transaction either.
        if (error instanceof ApiError && [400, 404].includes(error.status)) {
          setResult({ id: transactionId, status: "not_found" });
          return;
        }
        // A failed reload keeps the panel, and what is being typed in it.
        setResult((previous) =>
          previous?.status === "ok" && previous.id === transactionId
            ? { ...previous, stale: error }
            : { id: transactionId, status: "error", error }
        );
      });
    return () => controller.abort();
  }, [transactionId, attempt]);

  // While closing, keep showing the last result so the exit animation does
  // not flash a loading state.
  const loading = transactionId !== null && result?.id !== transactionId;
  const current = loading ? null : result;

  // Applied only to the transaction it was saved for: the panel may have
  // moved on to another one while the request was in flight.
  const locationSaved = (
    savedId: string,
    location: TransactionLocation | null
  ) =>
    setResult((previous) =>
      previous?.status === "ok" && previous.id === savedId
        ? {
            ...previous,
            data: { ...previous.data, location, locationIsManual: true },
          }
        : previous
    );

  const retry = () => setAttempt((n) => n + 1);
  // Refetch in place (a link changed or the row was edited): no loading state.
  const reload = () => {
    setAttempt((n) => n + 1);
    notifyChanged?.();
  };

  // The row was deleted: close the panel and tell the caller to refresh.
  const handleDeleted = () => {
    onClose();
    notifyChanged?.();
  };

  return (
    <Sheet
      open={transactionId !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent
        className="gap-0"
        // Focus the panel itself: auto-focusing its first tabbable (the Pendiente badge) pops that tooltip open.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (event.currentTarget as HTMLElement).focus();
        }}
      >
        {current?.status === "ok" ? (
          <TransactionDetailBody
            txn={current.data}
            reloading={retrying}
            loadError={
              current.stale != null && (
                <LoadError error={current.stale} retrying={retrying} onRetry={retry}>
                  No se pudo actualizar la transacción; lo que ves puede estar
                  desactualizado.
                </LoadError>
              )
            }
            onLocationSaved={locationSaved}
            onChanged={reload}
            onDeleted={handleDeleted}
          />
        ) : (
          <SheetHeader>
            <SheetTitle>
              {current?.status === "not_found"
                ? "Transacción no encontrada"
                : current?.status === "error"
                  ? "Transacción sin cargar"
                  : "Cargando transacción..."}
            </SheetTitle>
            <SheetDescription>
              {current?.status === "not_found"
                ? "Puede que haya sido eliminada o que el enlace sea incorrecto."
                : current?.status === "error"
                  ? "Ocurrió un error al consultar el servidor."
                  : "Detalle de la transacción"}
            </SheetDescription>
            {current?.status === "error" && (
              <LoadError
                className="mt-2"
                error={current.error}
                retrying={retrying}
                onRetry={retry}
              >
                No se pudo cargar la transacción.
              </LoadError>
            )}
          </SheetHeader>
        )}
      </SheetContent>
    </Sheet>
  );
}

/** The row carries a non-empty one-time override (V034). */
function hasCustomDescription(txn: TransactionDetail): boolean {
  return txn.customDescription !== null && txn.customDescription !== "";
}

/** The row came from a scraper or import (it has an external id), so its
 *  `description` is the stable scraped text an alias can key on (V035). */
function isScraped(txn: TransactionDetail): boolean {
  return txn.externalId !== null && txn.externalId !== "";
}

/** Whether to surface the scraped original: a custom override is in effect, or
 *  a scraped row has one set (even if it happens to read the same). */
function showOriginalDescription(txn: TransactionDetail): boolean {
  const scraped = txn.externalId !== null && txn.externalId !== "";
  return (
    txn.description !== txn.displayDescription ||
    (scraped && hasCustomDescription(txn))
  );
}

function TransactionDetailBody({
  txn,
  reloading,
  loadError,
  onLocationSaved,
  onChanged,
  onDeleted,
}: {
  txn: TransactionDetail;
  reloading: boolean;
  loadError: ReactNode;
  onLocationSaved: (
    savedId: string,
    location: TransactionLocation | null
  ) => void;
  onChanged: () => void;
  onDeleted: () => void;
}) {
  const productHref = `/institutions/${txn.institution.slug}/${txn.product.slug}`;
  const productName = displayProductName(txn.product, txn.institution.name);
  const kindLabel = KIND_INFO[txn.product.kind]?.labelEs ?? txn.product.kind;
  const [editing, setEditing] = useState(false);
  // What the last save did beyond this row (a category rule), shown until the
  // next edit; tied to the row it was saved for.
  const [notice, setNotice] = useState<{ id: string; text: string } | null>(
    null
  );

  const original = originalAmountFrom(txn.originalAmount, txn.originalCurrency);
  const impliedRate =
    original && formatImpliedRate(original, txn.amount, txn.product.currency);

  return (
    <>
      <SheetHeader className="border-b">
        <SheetTitle className="text-lg leading-snug break-words">
          {txn.displayDescription}
        </SheetTitle>
        <p
          className={cn(
            "text-2xl font-semibold tabular-nums",
            txn.amount < 0 ? "text-red-600" : "text-green-600"
          )}
        >
          {txn.amount < 0 ? "-" : "+"}
          {formatAmount(txn.product.currency, Math.abs(txn.amount))}
          <OriginalAmountNote
            amount={txn.originalAmount}
            currency={txn.originalCurrency}
            className="text-sm"
          />
        </p>
        <SheetDescription>
          {formatPlainDateEs(txn.transactionDate)}
          {txn.isPending && <PendingBadge className="ml-2 align-middle" />}
        </SheetDescription>
      </SheetHeader>

      <div className="flex-1 space-y-5 overflow-y-auto p-4">
        {loadError}
        <Section
          title="Detalles"
          action={
            !editing && (
              <Button
                variant="outline"
                size="xs"
                // The form sends what differs from this row, so an outdated
                // row could drop a change.
                disabled={reloading || Boolean(loadError)}
                onClick={() => {
                  setEditing(true);
                  setNotice(null);
                }}
              >
                Editar
              </Button>
            )
          }
        >
          {editing && (
            <TransactionEditForm
              txn={txn}
              onSaved={(text) => {
                setEditing(false);
                setNotice(text ? { id: txn.id, text } : null);
                onChanged();
              }}
              onCancel={() => setEditing(false)}
            />
          )}
          {!editing && (
          <>
          {notice?.id === txn.id && (
            <p className="text-sm text-muted-foreground" role="status">
              {notice.text}
            </p>
          )}
          {showOriginalDescription(txn) && (
            <Field label="Descripción original">
              <span className="inline-flex flex-wrap items-center gap-2">
                {txn.description}
                {hasCustomDescription(txn) && (
                  <Badge variant="secondary">personalizada</Badge>
                )}
              </span>
            </Field>
          )}
          {isScraped(txn) && (
            <Link
              href={`/automations?new=alias&description=${encodeURIComponent(
                txn.description
              )}`}
              className="block text-xs text-muted-foreground underline-offset-4 hover:underline"
            >
              Crear alias para esta descripción
            </Link>
          )}
          <Field label="Fecha de transacción">
            {formatPlainDateEs(txn.transactionDate)}
          </Field>
          {txn.accountingDate && (
            <Field label="Fecha contable">
              {formatPlainDateEs(txn.accountingDate)}
            </Field>
          )}
          <Field label="Mes asignado">
            {txn.scheduledMonth ? (
              formatMonthEs(txn.scheduledMonth)
            ) : (
              <Muted>Sin asignar</Muted>
            )}
          </Field>
          {impliedRate && (
            <Field label="Tipo de cambio">{impliedRate}</Field>
          )}
          {txn.billing && (
            <Field label="Facturación">
              {BILLING_STATUS_LABELS[txn.billing.status]}
              {txn.billing.estimated && <Muted> (estimado)</Muted>}
              {txn.billing.statementDate && (
                <span className="block text-xs text-muted-foreground">
                  Estado de cuenta del{" "}
                  {formatPlainDateEs(txn.billing.statementDate)}
                </span>
              )}
            </Field>
          )}
          <TransactionMerchantCategoryField
            key={txn.id}
            txn={txn}
            onSaved={onChanged}
            renderRow={(label, children) => (
              <Field label={label}>{children}</Field>
            )}
          />
          <Field label="Categoría">
            <span className="inline-flex flex-wrap items-center gap-2">
              {txn.category ? (
                <span>
                  {txn.category.parentName && (
                    <span className="text-muted-foreground">
                      {txn.category.parentName}
                      {CATEGORY_PATH_SEPARATOR}
                    </span>
                  )}
                  {txn.category.name}
                </span>
              ) : (
                <Muted>Sin categoría</Muted>
              )}
              {txn.isManuallyCategorized && (
                <Badge variant="secondary">manual</Badge>
              )}
            </span>
            {!txn.categoryId && !txn.isManuallyCategorized && (
              <CategorySuggestionHint
                key={txn.id}
                transactionId={txn.id}
                description={txn.description}
                onApplied={(text) => {
                  setNotice({ id: txn.id, text });
                  onChanged();
                }}
              />
            )}
          </Field>
          <Field label="Transferencia interna">
            {txn.transfer ? (
              <>
                <Link
                  href={`/transfers#transfer-${txn.transfer.id}`}
                  className="underline-offset-4 hover:underline"
                >
                  {txn.transfer.description}
                </Link>
                <span className="block text-xs text-muted-foreground">
                  {txn.transfer.side === "from" ? "Salida" : "Entrada"} ·{" "}
                  {formatPlainDateEs(txn.transfer.transferDate)} ·{" "}
                  {txn.transfer.status === "resolved" ? "Resuelta" : "Pendiente"}
                </span>
                {txn.transfer.autoLinked && (
                  <AutoLinkUndo
                    key={txn.transfer.id}
                    transferId={txn.transfer.id}
                    onUndone={onChanged}
                  />
                )}
              </>
            ) : txn.isInternalTransfer ? (
              "Sí"
            ) : (
              <>
                No
                <SuggestionHint
                  key={txn.id}
                  transactionId={txn.id}
                  onAutoLinked={onChanged}
                />
              </>
            )}
          </Field>
          </>
          )}
          <TransactionLocationField
            key={txn.id}
            transactionId={txn.id}
            location={txn.location}
            isManual={txn.locationIsManual}
            onSaved={onLocationSaved}
            renderRow={(label, children) => (
              <Field label={label}>{children}</Field>
            )}
          />
        </Section>

        <Separator />

        <Section title="Origen">
          <Field label="Institución">
            <Link
              href={`/institutions/${txn.institution.slug}`}
              className="inline-flex items-center gap-1.5 underline-offset-4 hover:underline"
            >
              <InstitutionLogo slug={txn.institution.slug} size="sm" />
              {txn.institution.name}
            </Link>
          </Field>
          <Field label="Producto">
            <Link
              href={productHref}
              className="underline-offset-4 hover:underline"
            >
              {productName}
            </Link>
            {kindLabel !== productName && (
              <span className="block text-xs text-muted-foreground">
                {kindLabel}
              </span>
            )}
          </Field>
          <Field label="Fuente">
            <Badge variant="outline">{txn.source}</Badge>
          </Field>
          <Field label="ID externo">
            {txn.externalId ? (
              <CopyableCode value={txn.externalId} label="ID externo" />
            ) : (
              <Muted>Sin ID externo</Muted>
            )}
          </Field>
        </Section>

        <Separator />

        <TransactionNotesField
          key={txn.id}
          transactionId={txn.id}
          notes={txn.notes}
          onSaved={onChanged}
          renderSection={(action, children) => (
            <Section title="Notas" action={action}>
              {children}
            </Section>
          )}
        />

        <Separator />

        <Section title="Metadatos">
          <Field label="ID">
            <CopyableCode value={txn.id} label="ID de la transacción" />
          </Field>
          <Field label="Creado">{formatTimestampEs(txn.createdAt)}</Field>
          <Field label="Actualizado">{formatTimestampEs(txn.updatedAt)}</Field>
        </Section>

        <Separator />

        <DeleteSection txn={txn} onDeleted={onDeleted} />
      </div>
    </>
  );
}

function Section({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {title}
        </h3>
        {action}
      </div>
      {children}
    </section>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <dl className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] gap-3 py-1 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </dl>
  );
}

function Muted({ children }: { children: ReactNode }) {
  return <span className="text-muted-foreground">{children}</span>;
}

/** Delete control with an inline confirm step (no browser confirm()). A row
 *  from a scraper or CSV (it has an external id) is hidden, not erased, so a
 *  re-scrape does not bring it back; that is surfaced as a short note. */
function DeleteSection({
  txn,
  onDeleted,
}: {
  txn: TransactionDetail;
  onDeleted: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const imported = txn.externalId !== null && txn.externalId !== "";

  const remove = async () => {
    setBusy(true);
    setFailed(false);
    try {
      const res = await fetch(
        `/api/transactions/${encodeURIComponent(txn.id)}`,
        { method: "DELETE" }
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      onDeleted();
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };

  if (!confirming) {
    return (
      <Button
        variant="outline"
        size="sm"
        className="text-destructive hover:text-destructive"
        onClick={() => setConfirming(true)}
      >
        Eliminar transacción
      </Button>
    );
  }

  return (
    <div className="space-y-2 rounded-md border border-destructive/40 p-3">
      <p className="text-sm">¿Eliminar esta transacción?</p>
      <p className="text-xs text-muted-foreground">
        {imported
          ? "Viene de un scraper o importación: se ocultará para que un nuevo scrape no la vuelva a traer."
          : "Es una entrada manual: se eliminará de forma definitiva."}
      </p>
      {failed && (
        <p role="alert" className="text-xs text-destructive">No se pudo eliminar.</p>
      )}
      <div className="flex gap-2">
        <Button
          variant="destructive"
          size="sm"
          onClick={remove}
          disabled={busy}
        >
          {busy ? "Eliminando..." : "Sí, eliminar"}
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => setConfirming(false)}
          disabled={busy}
        >
          Cancelar
        </Button>
      </div>
    </div>
  );
}

const noSubscribe = () => () => {};

/** The "Automática" badge of a transfer the suggestions linked on their own,
 *  and its undo: deleting it also dismisses the pair, so it is not linked
 *  again. */
function AutoLinkUndo({
  transferId,
  onUndone,
}: {
  transferId: string;
  onUndone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const undo = async () => {
    setBusy(true);
    setFailed(false);
    try {
      const res = await fetch("/api/transfers", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: transferId }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      onUndone();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="mt-1 flex flex-wrap items-center gap-2">
      <Badge variant="secondary">Automática</Badge>
      <Button size="xs" variant="outline" disabled={busy} onClick={undo}>
        Deshacer vínculo
      </Button>
      {failed && (
        <span role="alert" className="text-xs text-destructive">No se pudo deshacer</span>
      )}
    </span>
  );
}

/** "Parece una transferencia interna" when an unlinked row is in a current
 *  transfer suggestion, linking to the Sugeridas card. Loading the
 *  suggestions may link some on their own (this row among them), so
 *  `onAutoLinked` reloads the panel then. Silent on errors: it is only a
 *  hint. */
function SuggestionHint({
  transactionId,
  onAutoLinked,
}: {
  transactionId: string;
  onAutoLinked: () => void;
}) {
  const [suggested, setSuggested] = useState(false);
  // Read from the effect without refetching on every render.
  const onAutoLinkedRef = useRef(onAutoLinked);
  useEffect(() => {
    onAutoLinkedRef.current = onAutoLinked;
  });

  useEffect(() => {
    const controller = new AbortController();
    fetch(
      `/api/transfers/suggestions?transactionId=${encodeURIComponent(transactionId)}`,
      { signal: controller.signal }
    )
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { suggestions: unknown[]; autoLinked: string[] } | null) => {
        if (!controller.signal.aborted) {
          setSuggested((data?.suggestions.length ?? 0) > 0);
          if ((data?.autoLinked.length ?? 0) > 0) onAutoLinkedRef.current();
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [transactionId]);

  if (!suggested) return null;
  return (
    <Link
      href={`/transfers#${SUGGESTIONS_ANCHOR}`}
      className="block text-xs text-muted-foreground underline-offset-4 hover:underline"
    >
      Parece una transferencia interna
    </Link>
  );
}

/** Clipboard API exists only in secure contexts; false while server rendering. */
function useCanCopy(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => typeof navigator !== "undefined" && !!navigator.clipboard,
    () => false
  );
}

function CopyableCode({ value, label }: { value: string; label: string }) {
  const canCopy = useCanCopy();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = () => {
    navigator.clipboard
      .writeText(value)
      .then(() => setCopied(true))
      .catch(() => {});
  };

  return (
    <span className="inline-flex max-w-full items-start gap-1">
      <code className="min-w-0 font-mono text-xs break-all">{value}</code>
      {canCopy && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="-mt-0.5 shrink-0"
          onClick={copy}
          aria-label={copied ? "Copiado" : `Copiar ${label}`}
          title={copied ? "Copiado" : "Copiar"}
        >
          {copied ? <Check /> : <Copy />}
        </Button>
      )}
    </span>
  );
}

/** "enero de 2026" for a plain YYYY-MM-DD month start. */
function formatMonthEs(date: string): string {
  const [year, month] = date.split("-").map(Number);
  return new Date(year, month - 1, 1).toLocaleDateString("es-CL", {
    month: "long",
    year: "numeric",
  });
}
