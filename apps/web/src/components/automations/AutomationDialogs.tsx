"use client";

// The page's smaller dialogs: the preset menu behind "Nueva automatización",
// the delete confirmation (with the recompute choice) and "Reaplicar todas".

import { useState } from "react";
import { ChevronDown, Plus, RefreshCw } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import {
  AUTOMATION_PRESETS,
  PRESET_LABELS,
  type ApiAutomation,
  type AutomationPreset,
} from "@/lib/automations";
import { plural, responseIssues } from "./shared";

const PRESET_HINTS: Record<AutomationPreset, string> = {
  alias: "Muestra otro texto en lugar de la descripción del banco.",
  category: "Asigna una categoría según la descripción.",
  internal_transfer: "Marca como transferencia entre tus cuentas.",
  custom: "Combina condiciones y acciones a tu gusto.",
};

export function NewAutomationMenu({
  onPick,
  disabled,
}: {
  onPick: (preset: AutomationPreset) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button size="sm" disabled={disabled}>
          <Plus className="h-4 w-4" />
          Nueva automatización
          <ChevronDown className="h-4 w-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-1">
        <ul role="menu" aria-label="Tipo de automatización">
          {AUTOMATION_PRESETS.map((preset) => (
            <li key={preset} role="none">
              <button
                type="button"
                role="menuitem"
                className="w-full rounded-sm px-3 py-2 text-left hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                onClick={() => {
                  setOpen(false);
                  onPick(preset);
                }}
              >
                <span className="block text-sm font-medium">{PRESET_LABELS[preset]}</span>
                <span className="block text-xs text-muted-foreground">
                  {PRESET_HINTS[preset]}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

function changedLine(changed: number): string {
  return changed === 0
    ? "ninguna transacción cambió"
    : plural(changed, "transacción actualizada", "transacciones actualizadas");
}

export function DeleteAutomationDialog({
  automation,
  onClose,
  onDeleted,
}: {
  automation: ApiAutomation;
  onClose: () => void;
  onDeleted: (message: string) => void;
}) {
  const [recompute, setRecompute] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleDelete() {
    setDeleting(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/automations/${automation.id}?recompute=${recompute ? "true" : "false"}`,
        { method: "DELETE" }
      );
      if (!res.ok) {
        const [issue] = await responseIssues(res, "No se pudo eliminar la automatización");
        setError(issue.message);
        return;
      }
      const { changed } = (await res.json()) as { changed: number };
      onDeleted(
        recompute
          ? `Automatización eliminada; ${changedLine(changed)}.`
          : "Automatización eliminada; las transacciones quedan como estaban."
      );
    } catch {
      setError("No se pudo eliminar la automatización");
    } finally {
      setDeleting(false);
    }
  }

  return (
    // While deleting, the dialog stays open so its result lands where it started.
    <Dialog open onOpenChange={(open) => !open && !deleting && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Eliminar automatización</DialogTitle>
          <DialogDescription>
            ¿Eliminar &quot;{automation.name}&quot;? No se puede deshacer.
          </DialogDescription>
        </DialogHeader>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={recompute}
            onChange={(e) => setRecompute(e.target.checked)}
            className="mt-0.5 size-4"
          />
          <span>
            Recalcular transacciones afectadas
            <span className="block text-xs text-muted-foreground">
              Lo que esta automatización completó se borra o pasa a la siguiente que coincida.
              Lo que editaste a mano no cambia.
            </span>
          </span>
        </label>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={deleting}>
            Cancelar
          </Button>
          <Button variant="destructive" onClick={handleDelete} disabled={deleting}>
            {deleting ? "Eliminando..." : "Eliminar"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ReapplyAllButton({ disabled }: { disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  function handleOpenChange(next: boolean) {
    if (running) return;
    setOpen(next);
    if (next) {
      setResult(null);
      setError(null);
    }
  }

  async function handleReapply() {
    setRunning(true);
    setError(null);
    try {
      const res = await fetch("/api/automations/reapply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      if (!res.ok) throw new Error("failed");
      const { changed } = (await res.json()) as { changed: number };
      setResult(
        changed === 0
          ? "Listo: ninguna transacción cambió."
          : `Listo: ${plural(changed, "transacción actualizada", "transacciones actualizadas")}.`
      );
    } catch {
      setError("No se pudieron reaplicar las automatizaciones");
    } finally {
      setRunning(false);
    }
  }

  return (
    <>
      <Button size="sm" variant="outline" disabled={disabled} onClick={() => handleOpenChange(true)}>
        <RefreshCw className="h-4 w-4" />
        Reaplicar todas
      </Button>
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reaplicar todas las automatizaciones</DialogTitle>
            <DialogDescription>
              Recalcula cada transacción con las automatizaciones activas. Solo cambia lo
              que completaron las automatizaciones; lo que editaste a mano se mantiene.
            </DialogDescription>
          </DialogHeader>
          {result && (
            <p role="status" className="text-sm">
              {result}
            </p>
          )}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            {result ? (
              <Button onClick={() => handleOpenChange(false)}>Cerrar</Button>
            ) : (
              <>
                <Button variant="outline" onClick={() => handleOpenChange(false)} disabled={running}>
                  Cancelar
                </Button>
                <Button onClick={handleReapply} disabled={running}>
                  {running ? "Reaplicando..." : "Reaplicar"}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
