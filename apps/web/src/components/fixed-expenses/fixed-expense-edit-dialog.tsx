"use client";

import { useId, useState, type ReactNode } from "react";
import { Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ClpInput } from "@/components/ui/clp-input";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { SELECT_CLASS } from "@/components/ui/native-select";
import { formatClpInput } from "@/lib/clp-input";
import { cn } from "@/lib/utils";
import { readApiError } from "@/components/categories/shared";
import { FIXED_EXPENSE_KINDS, type FixedExpenseKind } from "@/lib/db/schema";
import {
  FIXED_EXPENSE_KIND_LABELS,
  parseFixedExpenseForm,
  ratioInput,
  type FixedExpense,
} from "@/lib/fixed-expenses";

/** A budget item not saved yet; a null amount leaves its field empty. */
export type FixedExpenseDraft = Omit<FixedExpense, "id" | "amount"> & {
  id?: undefined;
  amount: number | null;
};

/** Pencil button (or `trigger`) + dialog editing every field of one budget
 *  item. Without an id the item is new: the fields start from the draft and
 *  nothing is stored until the form is submitted. */
export function FixedExpenseEditDialog({
  expense,
  trigger,
  onSaved,
}: {
  expense: FixedExpense | FixedExpenseDraft;
  trigger?: ReactNode;
  onSaved: () => void;
}) {
  const isNew = expense.id === undefined;
  const initialAmount = expense.amount === null ? "" : formatClpInput(expense.amount);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(expense.name);
  const [kind, setKind] = useState<FixedExpenseKind>(expense.kind);
  const [amount, setAmount] = useState(initialAmount);
  const [isShared, setIsShared] = useState(expense.isShared);
  const [sharedRatio, setSharedRatio] = useState(ratioInput(expense.sharedRatio));
  const [activeFrom, setActiveFrom] = useState(expense.activeFrom ?? "");
  const [activeTo, setActiveTo] = useState(expense.activeTo ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  function handleOpenChange(next: boolean) {
    setOpen(next);
    if (!next) return;
    // Start every opening from the expense as it is now.
    setName(expense.name);
    setKind(expense.kind);
    setAmount(initialAmount);
    setIsShared(expense.isShared);
    setSharedRatio(ratioInput(expense.sharedRatio));
    setActiveFrom(expense.activeFrom ?? "");
    setActiveTo(expense.activeTo ?? "");
    setError(null);
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const parsed = parseFixedExpenseForm(
      {
        name,
        kind,
        amount,
        isShared,
        sharedRatio,
        activeFrom,
        activeTo,
      },
      expense.amount ?? undefined
    );
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/fixed-expenses", {
        method: isNew ? "POST" : "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(isNew ? parsed.body : { id: expense.id, ...parsed.body }),
      });
      if (res.status === 404) {
        setError("Este item ya no existe; recarga la página.");
        return;
      }
      if (!res.ok) {
        setError(await readApiError(res, "No se pudo guardar el item"));
        return;
      }
      setOpen(false);
      onSaved();
    } catch {
      setError("No se pudo guardar el item");
    } finally {
      setSaving(false);
    }
  }

  const idPrefix = `fixed-expense-${useId()}`;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        {trigger ?? (
          <button
            type="button"
            aria-label="Editar"
            className="text-muted-foreground hover:text-foreground"
          >
            <Pencil className="h-4 w-4" />
          </button>
        )}
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {isNew ? "Agregar al presupuesto" : "Editar item del presupuesto"}
          </DialogTitle>
          <DialogDescription>
            {isNew
              ? "Revisa los datos del cobro. Nada se guarda hasta que lo agregues."
              : "Si el item dejó de existir, ponle una fecha de término en vez de eliminarlo: se conserva su historia y deja de sumar al presupuesto desde el día siguiente."}
          </DialogDescription>
        </DialogHeader>

        {/* parseFixedExpenseForm validates; the browser's step checks would
            refuse a stored 0.6550 ratio. */}
        <form noValidate onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor={`${idPrefix}-name`} className="text-sm font-medium">
              Nombre
            </label>
            <Input
              id={`${idPrefix}-name`}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="flex flex-wrap gap-4">
            <div className="space-y-1.5">
              <label
                htmlFor={`${idPrefix}-kind`}
                className="block text-sm font-medium"
              >
                Tipo
              </label>
              <select
                id={`${idPrefix}-kind`}
                className={cn(SELECT_CLASS, "w-48")}
                value={kind}
                onChange={(e) => setKind(e.target.value as FixedExpenseKind)}
              >
                {FIXED_EXPENSE_KINDS.map((option) => (
                  <option key={option} value={option}>
                    {FIXED_EXPENSE_KIND_LABELS[option]}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <label
                htmlFor={`${idPrefix}-amount`}
                className="block text-sm font-medium"
              >
                Monto (CLP)
              </label>
              <ClpInput
                id={`${idPrefix}-amount`}
                className="w-40"
                value={amount}
                onValueChange={setAmount}
              />
            </div>
          </div>

          <div className="flex items-end gap-4">
            <label className="flex h-9 items-center gap-2 text-sm font-medium">
              <input
                type="checkbox"
                className="h-4 w-4"
                checked={isShared}
                onChange={(e) => setIsShared(e.target.checked)}
              />
              Compartido
            </label>
            {isShared && (
              <div className="space-y-1.5">
                <label
                  htmlFor={`${idPrefix}-ratio`}
                  className="block text-sm font-medium"
                >
                  Ratio
                </label>
                <Input
                  id={`${idPrefix}-ratio`}
                  type="number"
                  step="0.01"
                  min="0"
                  max="1"
                  className="w-24"
                  value={sharedRatio}
                  onChange={(e) => setSharedRatio(e.target.value)}
                />
              </div>
            )}
          </div>

          <div className="flex flex-wrap gap-4">
            <div className="space-y-1.5">
              <label
                htmlFor={`${idPrefix}-from`}
                className="block text-sm font-medium"
              >
                Vigente desde
              </label>
              <Input
                id={`${idPrefix}-from`}
                type="date"
                className="w-44"
                value={activeFrom}
                onChange={(e) => setActiveFrom(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <label
                htmlFor={`${idPrefix}-to`}
                className="block text-sm font-medium"
              >
                Vigente hasta
              </label>
              <Input
                id={`${idPrefix}-to`}
                type="date"
                className="w-44"
                value={activeTo}
                onChange={(e) => setActiveTo(e.target.value)}
              />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            Ambas fechas son opcionales y se incluyen en la vigencia.
          </p>

          {error && (
            <p role="alert" className="text-sm text-destructive dark:text-destructive-foreground">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="submit" disabled={saving}>
              {saving ? "Guardando…" : isNew ? "Agregar" : "Guardar cambios"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
