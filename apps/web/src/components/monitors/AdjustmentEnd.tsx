"use client";

import { useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatLocalDate, getMonthEnd } from "@/lib/monitors/dates";
import { formatPlainDateEs } from "@/lib/utils";
import type { ApiAdjustment } from "@/components/monitors/shared";

export const END_DATE_ERROR =
  "Elige una fecha de término igual o posterior a la de la transacción.";

/** YYYY-MM of `month` shifted by `delta` months. */
export function shiftMonth(month: string, delta: number): string {
  const [year, monthNumber] = month.split("-").map(Number);
  return formatLocalDate(new Date(year, monthNumber - 1 + delta, 1)).slice(0, 7);
}

/** "enero" for a day of January. */
function monthName(day: string): string {
  const [year, month] = day.split("-").map(Number);
  return new Date(year, month - 1, 1).toLocaleDateString("es-CL", { month: "long" });
}

/** When a variación ends: its transaction's month end, the next one's, or a
 *  typed date ("" while incomplete). */
export type EndChoice =
  | { kind: "month" }
  | { kind: "next-month" }
  | { kind: "date"; date: string };

/** The day a choice stands for, given the transaction's month (YYYY-MM). */
export function resolveEndChoice(choice: EndChoice, month: string): string {
  if (choice.kind === "date") return choice.date;
  return getMonthEnd(
    `${choice.kind === "month" ? month : shiftMonth(month, 1)}-01`
  );
}

/** The API's `endDate`: null leaves the default, the transaction's month end. */
export function toEndDate(choice: EndChoice, month: string): string | null {
  return choice.kind === "month" ? null : resolveEndChoice(choice, month);
}

/** The "Ignorar hasta" date with its month-end shortcuts. */
export function AdjustmentEndField({
  choice,
  month,
  min,
  onChange,
}: {
  choice: EndChoice;
  /** The transaction's month (YYYY-MM). */
  month: string;
  min?: string;
  onChange: (choice: EndChoice) => void;
}) {
  const value = resolveEndChoice(choice, month);
  const shortcuts = (["month", "next-month"] as const).map((kind) => ({
    kind,
    day: resolveEndChoice({ kind }, month),
  }));
  return (
    <div className="flex flex-wrap items-center gap-2">
      <label className="flex items-center gap-2 text-sm">
        Ignorar hasta
        <Input
          type="date"
          className="w-auto"
          min={min}
          value={value}
          onChange={(e) => onChange({ kind: "date", date: e.target.value })}
        />
      </label>
      <div className="flex gap-1">
        {shortcuts.map(({ kind, day }) => (
          <Button
            key={kind}
            type="button"
            size="sm"
            variant={day === value ? "secondary" : "ghost"}
            aria-pressed={day === value}
            onClick={() => onChange({ kind })}
          >
            Fin de {monthName(day)}
          </Button>
        ))}
      </div>
    </div>
  );
}

/** Change when one variación ends. `onSaved` runs after the write. */
export function EditAdjustmentEndDialog({
  adjustment,
  onClose,
  onSaved,
}: {
  adjustment: ApiAdjustment;
  onClose: () => void;
  onSaved: () => void;
}) {
  const month = adjustment.transactionDate.slice(0, 7);
  const [choice, setChoice] = useState<EndChoice>(
    adjustment.endDate == null
      ? { kind: "month" }
      : { kind: "date", date: adjustment.endDate }
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Opened without a trigger, so it returns the focus itself.
  const opener = useRef<Element | null>(null);

  async function handleSave() {
    if (resolveEndChoice(choice, month) < adjustment.transactionDate) {
      setError(END_DATE_ERROR);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/monitors/${adjustment.monitorId}/adjustments/${adjustment.id}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ endDate: toEndDate(choice, month) }),
        }
      );
      if (res.ok) {
        onSaved();
        return;
      }
      const data = await res.json().catch(() => null);
      setError(
        res.status === 404
          ? "Esta variación ya no existe."
          : data?.field === "endDate"
            ? END_DATE_ERROR
            : "No se pudo cambiar el término."
      );
    } catch {
      setError("No se pudo cambiar el término.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent
        onOpenAutoFocus={() => {
          opener.current = document.activeElement;
        }}
        onCloseAutoFocus={(event) => {
          if (!(opener.current instanceof HTMLElement)) return;
          event.preventDefault();
          opener.current.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>Cambiar término</DialogTitle>
          <DialogDescription>
            El monitor ignora «{adjustment.description}» desde el{" "}
            {formatPlainDateEs(adjustment.transactionDate)} hasta el día que
            elijas, inclusive.
          </DialogDescription>
        </DialogHeader>
        <AdjustmentEndField
          choice={choice}
          month={month}
          min={adjustment.transactionDate}
          onChange={(next) => {
            setChoice(next);
            setError(null);
          }}
        />
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={saving} onClick={onClose}>
            Cancelar
          </Button>
          <Button disabled={saving} onClick={handleSave}>
            {saving ? "Guardando..." : "Guardar"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
