"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { Pencil, Store } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { MerchantCategorySelect } from "@/components/transactions/merchant-category-select";
import type { TransactionDetail } from "@/app/api/transactions/[id]/route";
import {
  merchantCategoryText,
  type MerchantCategoryCatalog,
} from "@/lib/merchant-category";

const SAVE_FAILED = "No se pudo guardar el rubro.";

/** Who assigned the rubro, for the line under it. */
function AssignedBy({ txn }: { txn: TransactionDetail }) {
  const automation = txn.assignedMerchantCategoryAutomation;
  if (automation) {
    return automation.name ? (
      <>
        Asignado por la automatización{" "}
        <Link href="/automations" className="underline-offset-4 hover:underline">
          {automation.name}
        </Link>
      </>
    ) : (
      <>Asignado por una automatización eliminada</>
    );
  }
  return txn.assignedMerchantCategoryIsManual ? <>Asignado a mano</> : <>Asignado</>;
}

/**
 * The detail panel's "Rubro del comercio": the code the card network reported
 * or the one assigned when it reported none (V059), saying which and by whom;
 * with both, the assigned one shows as inactive. A row without a source code
 * can have its rubro assigned, changed or cleared by hand through PATCH
 * /api/transactions/[id]. Key it by the transaction id; `onSaved` reloads the row.
 */
export function TransactionMerchantCategoryField({
  txn,
  onSaved,
  renderRow,
}: {
  txn: TransactionDetail;
  onSaved: () => void;
  /** Renders a label/value row in the panel's own layout. */
  renderRow: (label: string, children: ReactNode) => ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const [catalog, setCatalog] = useState<MerchantCategoryCatalog | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const source = txn.merchantCategoryCode;
  const assigned = txn.assignedMerchantCategoryCode;
  // A reported code always wins, so only a row without one can be assigned.
  const editable = source === null;

  const startEditing = async () => {
    setDraft(assigned ?? "");
    setError(null);
    setEditing(true);
    if (catalog) return;
    try {
      const res = await fetch("/api/merchant-categories");
      if (!res.ok) throw new Error("failed");
      setCatalog((await res.json()) as MerchantCategoryCatalog);
    } catch {
      setError("No se pudo cargar la lista de rubros.");
    }
  };

  const save = async (code: string | null) => {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/transactions/${encodeURIComponent(txn.id)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ assignedMerchantCategoryCode: code }),
        }
      );
      if (!res.ok) {
        setError(SAVE_FAILED);
        return;
      }
      setEditing(false);
      onSaved();
    } catch {
      setError(SAVE_FAILED);
    } finally {
      setSaving(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (draft) void save(draft);
  };

  if (editing) {
    return (
      <form
        onSubmit={submit}
        className="space-y-2 rounded-md border p-3"
        aria-label="Asignar rubro"
      >
        <p className="text-sm font-medium">Rubro del comercio</p>
        {catalog ? (
          <MerchantCategorySelect
            catalog={catalog}
            value={draft}
            onChange={setDraft}
            aria-label="Rubro"
            disabled={saving}
          />
        ) : (
          !error && <p className="text-sm text-muted-foreground">Cargando rubros...</p>
        )}
        <p className="text-xs text-muted-foreground">
          La red de la tarjeta no informó un rubro para esta transacción. Si lo informa
          después, ese es el que vale.
        </p>
        {error && (
          <p role="alert" className="text-sm text-red-600">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-2 pt-1">
          <Button type="submit" size="sm" disabled={saving || !draft}>
            {saving ? "Guardando..." : "Guardar"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={saving}
            onClick={() => setEditing(false)}
          >
            Cancelar
          </Button>
          {assigned && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="ml-auto text-red-600"
              disabled={saving}
              onClick={() => void save(null)}
            >
              Quitar rubro
            </Button>
          )}
        </div>
      </form>
    );
  }

  if (source === null && assigned === null) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="text-muted-foreground"
          onClick={() => void startEditing()}
        >
          <Store />
          Asignar rubro
        </Button>
        {txn.assignedMerchantCategoryIsManual && (
          // Cleared by the user: automations will not fill it back in.
          <span className="text-xs text-muted-foreground">
            Rubro quitado manualmente
          </span>
        )}
      </div>
    );
  }

  return renderRow(
    "Rubro del comercio",
    <span className="flex items-start gap-1">
      <span className="min-w-0 flex-1 space-y-0.5">
        {source !== null ? (
          <>
            <span className="block">
              {merchantCategoryText(source, txn.merchantCategoryLabel)}
            </span>
            <span className="block text-xs text-muted-foreground">
              Informado por la red de la tarjeta
            </span>
            {assigned !== null && (
              <span className="block text-xs text-muted-foreground">
                <Badge variant="outline" className="mr-1">
                  inactivo
                </Badge>
                {merchantCategoryText(assigned, txn.assignedMerchantCategoryLabel)}
                {" · "}
                <AssignedBy txn={txn} />
              </span>
            )}
          </>
        ) : (
          assigned !== null && (
            <>
              <span className="block">
                {merchantCategoryText(assigned, txn.assignedMerchantCategoryLabel)}
              </span>
              <span className="block text-xs text-muted-foreground">
                <AssignedBy txn={txn} />
              </span>
            </>
          )
        )}
      </span>
      {editable && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="-mt-0.5 shrink-0"
          onClick={() => void startEditing()}
          aria-label="Editar rubro"
          title="Editar rubro"
        >
          <Pencil />
        </Button>
      )}
    </span>
  );
}
