"use client";

// The automation editor dialog: name, priority, how the conditions combine,
// the condition rows, the actions and a live preview. Saves with POST (new)
// or PATCH (edit); the schema checks the form first, and a server 400 lands
// on the same fields through its `issues` paths.

import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { Plus } from "lucide-react";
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
import { Switch } from "@/components/ui/switch";
import { CategoryPicker } from "@/components/categories/CategoryPicker";
import { LocationPicker } from "@/components/transactions/location-picker";
import { MerchantCategorySelect } from "@/components/transactions/merchant-category-select";
import {
  ACTION_KEYS,
  AUTOMATION_CONDITIONS_MAX,
  AUTOMATION_NAME_MAX_LENGTH,
  AUTOMATION_PRIORITY_MAX,
  AUTOMATION_PRIORITY_MIN,
  AUTOMATION_TEXT_MAX_LENGTH,
  PRESET_LABELS,
  type ActionKey,
  type ApiAutomation,
  type AutomationMatchMode,
} from "@/lib/automations";
import {
  ACTION_LABELS,
  buildAutomationBody,
  clipText,
  conditionRow,
  emptyConditionDraft,
  issuesAt,
  parseFormDefinition,
  replaceConditionDraft,
  type AutomationForm,
  type FormIssue,
} from "@/lib/automations/form";
import type { TreeCategory } from "@/lib/category-tree";
import type { LocationPick } from "@/lib/location-search";
import { cn } from "@/lib/utils";
import { AutomationPreview } from "./AutomationPreview";
import { ConditionEditor } from "./ConditionEditor";
import { plural, responseIssues, summaryLookups, type AutomationOptions } from "./shared";

/** The PATCH fields: the preset only when it changed, so a stored null (or
 *  a preset kept as is) is never rewritten. */
function patchBody<T extends { preset: ApiAutomation["preset"] }>(
  body: T,
  editing: ApiAutomation
): Omit<T, "preset"> & { preset?: ApiAutomation["preset"] } {
  const { preset, ...rest } = body;
  return preset === editing.preset ? rest : { ...rest, preset };
}

export type EditorTarget =
  | { mode: "create"; form: AutomationForm }
  | { mode: "edit"; automation: ApiAutomation; form: AutomationForm };

const MATCH_MODE_LABELS: Record<AutomationMatchMode, string> = {
  all: "Todas las condiciones",
  any: "Cualquier condición",
};

/** Paths the form shows next to a field; anything else lists at the end. */
const PLACED = /^(name|priority|matchMode|conditions\[\d+\]|actions)([.[]|$)/;

function changedMessage(verb: string, changed: number): string {
  return changed === 0
    ? `${verb}; ninguna transacción cambió.`
    : `${verb}; ${plural(changed, "transacción actualizada", "transacciones actualizadas")}.`;
}

export function AutomationEditor({
  target,
  categories,
  options,
  loadError,
  onClose,
  onSaved,
}: {
  target: EditorTarget;
  categories: readonly TreeCategory[];
  options: AutomationOptions;
  /** Said here too: the dialog covers the page's own message. */
  loadError?: ReactNode;
  onClose: () => void;
  /** After a save, with a line saying what changed. */
  onSaved: (message: string) => void;
}) {
  const editing = target.mode === "edit" ? target.automation : null;
  const [form, setForm] = useState<AutomationForm>(target.form);
  const [apply, setApply] = useState(true);
  const [saving, setSaving] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [serverIssues, setServerIssues] = useState<FormIssue[] | null>(null);

  const lookups = useMemo(() => summaryLookups(categories, options), [categories, options]);
  const rubroCatalog = useMemo(
    () => ({ groups: options.merchantCategoryGroups, codes: options.merchantCategories }),
    [options]
  );
  const parsed = useMemo(() => parseFormDefinition(form), [form]);
  const built = useMemo(() => buildAutomationBody(form, lookups), [form, lookups]);
  const issues: FormIssue[] =
    serverIssues ?? (attempted && !built.ok ? built.issues : []);

  function update(next: Partial<AutomationForm>) {
    setForm((f) => ({ ...f, ...next }));
    setServerIssues(null);
  }

  /** Condition edits apply to the latest rows: a map lookup can resolve
   *  after other rows changed, through a callback from an older render. */
  function updateConditions(change: (rows: AutomationForm["conditions"]) => AutomationForm["conditions"]) {
    setForm((f) => ({ ...f, conditions: change(f.conditions) }));
    setServerIssues(null);
  }

  function setAction<K extends ActionKey>(key: K, value: Partial<AutomationForm["actions"][K]>) {
    setForm((f) => ({
      ...f,
      actions: { ...f.actions, [key]: { ...f.actions[key], ...value } },
    }));
    setServerIssues(null);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setAttempted(true);
    setServerIssues(null);
    if (!built.ok) return;
    setSaving(true);
    try {
      const res = editing
        ? await fetch(`/api/automations/${editing.id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...patchBody(built.body, editing), recompute: apply }),
          })
        : await fetch("/api/automations", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...built.body, enabled: true, applyToExisting: apply }),
          });
      if (!res.ok) {
        setServerIssues(await responseIssues(res, "No se pudo guardar la automatización"));
        return;
      }
      const { changed } = (await res.json()) as { changed: number };
      onSaved(
        changedMessage(
          editing ? "Automatización guardada" : "Automatización creada",
          apply ? changed : 0
        )
      );
    } catch {
      setServerIssues([{ path: "", message: "No se pudo guardar la automatización" }]);
    } finally {
      setSaving(false);
    }
  }

  const fieldError = (path: string) =>
    issuesAt(issues, path)
      .map((i) => i.message)
      .join(". ");
  const otherIssues = issues.filter((i) => !PLACED.test(i.path));
  const actionsRootError = issues.filter((i) => i.path === "actions");

  return (
    // While saving, the dialog stays open (Escape, outside click, the close
    // button and Cancelar do nothing), so its result lands where it started.
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent className="sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>
            {editing ? "Editar automatización" : "Nueva automatización"}
          </DialogTitle>
          <DialogDescription>
            {form.preset ? `${PRESET_LABELS[form.preset]}. ` : ""}Se aplica a las transacciones nuevas al importarse
            y, si lo eliges al guardar, a las existentes.
          </DialogDescription>
        </DialogHeader>

        {loadError}

        <form onSubmit={handleSubmit} className="space-y-6" noValidate>
          <div className="flex flex-wrap items-start gap-3">
            <div className="min-w-64 flex-1">
              <label htmlFor="automation-name" className="mb-1 block text-sm font-medium">
                Nombre
              </label>
              <Input
                id="automation-name"
                value={form.name}
                maxLength={AUTOMATION_NAME_MAX_LENGTH}
                aria-invalid={fieldError("name") ? true : undefined}
                aria-describedby={
                  fieldError("name") ? "automation-name-help automation-name-error" : "automation-name-help"
                }
                placeholder={built.ok ? built.body.name : "Opcional"}
                onChange={(e) => update({ name: e.target.value })}
              />
              <p id="automation-name-help" className="mt-1 text-xs text-muted-foreground">
                Si lo dejas vacío, se usa el que se muestra de ejemplo.
              </p>
              {fieldError("name") && (
                <p id="automation-name-error" className="text-sm text-destructive">
                  {fieldError("name")}
                </p>
              )}
            </div>
            <div className="w-32">
              <label htmlFor="automation-priority" className="mb-1 block text-sm font-medium">
                Prioridad
              </label>
              <Input
                id="automation-priority"
                type="text"
                inputMode="numeric"
                autoComplete="off"
                value={form.priority}
                aria-invalid={fieldError("priority") ? true : undefined}
                aria-describedby={
                  fieldError("priority")
                    ? "automation-priority-help automation-priority-error"
                    : "automation-priority-help"
                }
                onChange={(e) => update({ priority: e.target.value })}
              />
              {fieldError("priority") && (
                <p id="automation-priority-error" className="text-sm text-destructive">
                  {fieldError("priority")}
                </p>
              )}
            </div>
          </div>
          <p id="automation-priority-help" className="-mt-4 text-xs text-muted-foreground">
            Si dos automatizaciones quieren cambiar el mismo campo, gana la de mayor
            prioridad (en empate, la más antigua). Una nueva parte sobre todas las
            existentes. Es un número entero entre{" "}
            {AUTOMATION_PRIORITY_MIN.toLocaleString("es-CL")} y{" "}
            {AUTOMATION_PRIORITY_MAX.toLocaleString("es-CL")}.
          </p>

          <fieldset className="space-y-3" aria-label="Condiciones">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-sm font-medium">Condiciones</span>
              <div
                role="radiogroup"
                aria-label="Cómo se combinan las condiciones"
                className="inline-flex rounded-md border p-0.5"
              >
                {(["all", "any"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={form.matchMode === mode}
                    onClick={() => update({ matchMode: mode })}
                    className={cn(
                      "rounded-sm px-3 py-1 text-sm transition-colors",
                      form.matchMode === mode
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {MATCH_MODE_LABELS[mode]}
                  </button>
                ))}
              </div>
            </div>
            <div className="space-y-2">
              {form.conditions.map((row, index) => {
                const prefix = `conditions[${index}]`;
                return (
                  <ConditionEditor
                    key={row.key}
                    draft={row.draft}
                    prefix={prefix}
                    issues={issuesAt(issues, prefix)}
                    options={options}
                    categories={categories}
                    canRemove={form.conditions.length > 1}
                    onRemove={() =>
                      updateConditions((rows) => rows.filter((r) => r.key !== row.key))
                    }
                    onChange={(draft) =>
                      updateConditions((rows) => replaceConditionDraft(rows, row.key, draft))
                    }
                  />
                );
              })}
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={form.conditions.length >= AUTOMATION_CONDITIONS_MAX}
              onClick={() =>
                updateConditions((rows) => [
                  ...rows,
                  conditionRow(emptyConditionDraft("description")),
                ])
              }
            >
              <Plus className="h-4 w-4" />
              Agregar condición
            </Button>
          </fieldset>

          <fieldset className="space-y-3">
            <legend className="text-sm font-medium">Acciones</legend>
            <div className="space-y-2">
              {ACTION_KEYS.map((key) => {
                const action = form.actions[key];
                const error = fieldError(`actions.${key}`);
                return (
                  <div key={key} className="flex flex-wrap items-center gap-3 rounded-md border p-3">
                    <label className="flex w-64 items-center gap-2 text-sm">
                      <Switch
                        checked={action.on}
                        onCheckedChange={(on) => setAction(key, { on })}
                        aria-label={ACTION_LABELS[key]}
                      />
                      {ACTION_LABELS[key]}
                    </label>
                    {action.on && key === "set_category" && (
                      <CategoryPicker
                        className="min-w-56 flex-1"
                        categories={categories}
                        value={form.actions.set_category.value}
                        aria-label="Categoría a asignar"
                        onChange={(value) => setAction("set_category", { value })}
                      />
                    )}
                    {action.on && (key === "set_description" || key === "set_note") && (
                      <Input
                        className="min-w-56 flex-1"
                        value={form.actions[key].value}
                        maxLength={AUTOMATION_TEXT_MAX_LENGTH}
                        aria-label={key === "set_description" ? "Nueva descripción" : "Nota"}
                        aria-invalid={error ? true : undefined}
                        aria-describedby={error ? `automation-${key}-error` : undefined}
                        placeholder={
                          key === "set_description" ? "Ej: Supermercado del barrio" : "Ej: Reembolsable"
                        }
                        onChange={(e) => setAction(key, { value: e.target.value })}
                      />
                    )}
                    {action.on && key === "set_location" && (
                      <LocationActionInputs
                        value={form.actions.set_location}
                        options={options}
                        invalid={!!error}
                        describedBy={error ? `automation-${key}-error` : "automation-set_location-help"}
                        onChange={(value) => setAction("set_location", value)}
                      />
                    )}
                    {action.on && key === "set_merchant_category" && (
                      <MerchantCategorySelect
                        className="min-w-56 flex-1"
                        catalog={rubroCatalog}
                        value={form.actions.set_merchant_category.value}
                        aria-label="Rubro a asignar"
                        invalid={!!error}
                        describedBy={
                          error
                            ? `automation-${key}-error`
                            : "automation-set_merchant_category-help"
                        }
                        onChange={(value) => setAction("set_merchant_category", { value })}
                      />
                    )}
                    {action.on && key === "set_merchant_category" && (
                      <p
                        id="automation-set_merchant_category-help"
                        className="w-full text-xs text-muted-foreground"
                      >
                        Solo se asigna a transacciones sin rubro informado por la red de la
                        tarjeta. Si después llega el informado, ese es el que vale.
                      </p>
                    )}
                    {action.on && key === "set_location" && (
                      <p
                        id="automation-set_location-help"
                        className="w-full text-xs text-muted-foreground"
                      >
                        Solo se asigna a transacciones sin ubicación. Busca un lugar o haz clic
                        en el mapa para completar los campos y el pin; puedes editarlos después.
                      </p>
                    )}
                    {error && (
                      <p id={`automation-${key}-error`} className="w-full text-sm text-destructive">
                        {error}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
            {actionsRootError.length > 0 && (
              <p className="text-sm text-destructive">{actionsRootError[0].message}</p>
            )}
            <p className="text-xs text-muted-foreground">
              Solo completa campos vacíos; nunca reemplaza lo que editaste a mano.
            </p>
          </fieldset>

          <AutomationPreview
            definition={parsed.ok ? parsed.definition : null}
            selfId={editing?.id}
            disabled={editing ? !editing.enabled : false}
            onRaisePriority={(p) => update({ priority: String(p) })}
          />

          {otherIssues.length > 0 && (
            <ul className="space-y-0.5 text-sm text-destructive" role="alert">
              {otherIssues.map((issue) => (
                <li key={`${issue.path}:${issue.message}`}>{issue.message}</li>
              ))}
            </ul>
          )}

          <DialogFooter className="items-center sm:justify-between">
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={apply}
                onChange={(e) => setApply(e.target.checked)}
                className="size-4"
              />
              {editing ? "Recalcular transacciones afectadas" : "Aplicar a transacciones existentes"}
            </label>
            <div className="flex gap-2">
              <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
                Cancelar
              </Button>
              <Button type="submit" disabled={saving}>
                {saving ? "Guardando..." : editing ? "Guardar" : "Crear"}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type LocationActionDraft = AutomationForm["actions"]["set_location"];

/** Lugar, Ciudad and País (with the datalist suggestions) plus the shared map
 *  picker: a picked place fills the three texts and the pin, a map click the
 *  pin and then its city and country. */
function LocationActionInputs({
  value,
  options,
  invalid,
  describedBy,
  onChange,
}: {
  value: LocationActionDraft;
  options: AutomationOptions;
  invalid: boolean;
  describedBy: string;
  onChange: (value: Partial<LocationActionDraft>) => void;
}) {
  // Ciudad/País typed by hand since the last pin: a late reverse lookup for
  // that pin must not overwrite them (as in the transaction location form).
  const editedRef = useRef({ city: false, country: false });
  const onPick = useCallback(
    (pick: LocationPick, source?: "reverse") => {
      const next: Partial<LocationActionDraft> = {};
      if (pick.name !== undefined) next.name = clipText(pick.name);
      if (pick.city !== undefined && !(source === "reverse" && editedRef.current.city)) {
        next.city = clipText(pick.city);
      }
      if (pick.country !== undefined && !(source === "reverse" && editedRef.current.country)) {
        next.country = clipText(pick.country);
      }
      if (pick.latitude !== undefined && pick.longitude !== undefined) {
        next.latitude = pick.latitude;
        next.longitude = pick.longitude;
      }
      if (source !== "reverse" && (pick.latitude !== undefined || pick.city !== undefined)) {
        editedRef.current = { city: false, country: false };
      }
      onChange(next);
    },
    [onChange]
  );
  const fields = [
    { key: "name", label: "Lugar", placeholder: "Ej: Tienda de prueba", list: [] as string[] },
    { key: "city", label: "Ciudad", placeholder: "Ej: Santiago", list: options.locations.cities },
    { key: "country", label: "País", placeholder: "Ej: Chile", list: options.locations.countries },
  ] as const;
  const pin =
    value.latitude !== null && value.longitude !== null
      ? { latitude: value.latitude, longitude: value.longitude }
      : null;
  return (
    <div className="w-full space-y-2">
      <div className="flex flex-wrap gap-2">
        {fields.map((field) => {
          const listId = field.list.length > 0 ? `automation-location-${field.key}-list` : undefined;
          return (
            <div key={field.key} className="min-w-36 flex-1">
              <label
                htmlFor={`automation-location-${field.key}`}
                className="mb-1 block text-xs text-muted-foreground"
              >
                {field.label}
              </label>
              <Input
                id={`automation-location-${field.key}`}
                value={value[field.key]}
                maxLength={AUTOMATION_TEXT_MAX_LENGTH}
                list={listId}
                placeholder={field.placeholder}
                aria-invalid={invalid || undefined}
                aria-describedby={describedBy}
                onChange={(e) => {
                  if (field.key !== "name") editedRef.current[field.key] = true;
                  onChange({ [field.key]: e.target.value });
                }}
              />
              {listId && (
                <datalist id={listId}>
                  {field.list.map((item) => (
                    <option key={item} value={item} />
                  ))}
                </datalist>
              )}
            </div>
          );
        })}
      </div>
      <LocationPicker
        value={pin}
        onPick={onPick}
        onClear={() => onChange({ latitude: null, longitude: null })}
      />
    </div>
  );
}
