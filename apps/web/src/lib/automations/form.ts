// The automation editor's form state and its conversions: an ApiAutomation or
// a preset into editable rows of strings, and those rows back into the API
// body, checked with the same zod schemas the routes use. Pure (no React), so
// it unit-tests without a DOM.

import type { z } from "zod";
import {
  AUTOMATION_TEXT_MAX_LENGTH,
  ACTION_KEYS,
  NEAR_RADIUS_DEFAULT_M,
  automationDefinitionSchema,
  createAutomationSchema,
  type ActionKey,
  type ApiAutomation,
  type AutomationActions,
  type AutomationCondition,
  type AutomationDefinition,
  type AutomationMatchMode,
  type AutomationPreset,
  type ConditionField,
  type DescriptionOp,
  type Direction,
  type LocationOp,
  type LocationSubfield,
} from "./schema";
import { clipName } from "./presets";
import { summarizeAutomation, type SummaryLookups } from "./summary";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** One condition as the builder edits it: numbers and dates as the strings
 *  their inputs hold, so a half-typed value never throws. */
export type ConditionDraft =
  | { field: "description"; op: DescriptionOp; value: string }
  | { field: "amount"; min: string; max: string; currency: string; abs: boolean }
  | { field: "direction"; value: Direction }
  | { field: "currency"; values: string[] }
  | { field: "product"; values: string[] }
  | { field: "institution"; values: string[] }
  | { field: "product_kind"; values: string[] }
  | { field: "date_range"; from: string; to: string }
  | { field: "day_of_month"; from: string; to: string }
  | { field: "weekday"; values: number[] }
  | {
      field: "location";
      /** "near" is the point-and-radius kind; "text" tests `subfield` with
       *  `op` against `value`. Both kinds' inputs are kept, so switching back
       *  and forth loses nothing (the text op included). */
      kind: "text" | "near";
      op: LocationOp;
      subfield: LocationSubfield;
      value: string;
      latitude: number | null;
      longitude: number | null;
      /** As typed, in metres. */
      radius: string;
      /** The picked place's name (display only). */
      label: string;
    }
  | { field: "merchant_category_code"; values: string[] }
  | { field: "category"; op: "is_empty" | "in"; values: string[] };

/** A builder row: the draft plus a stable React key. */
export interface ConditionRow {
  key: string;
  draft: ConditionDraft;
}

export interface ActionsDraft {
  set_category: { on: boolean; value: string };
  set_description: { on: boolean; value: string };
  set_note: { on: boolean; value: string };
  mark_internal_transfer: { on: boolean };
  set_location: {
    on: boolean;
    name: string;
    city: string;
    country: string;
    latitude: number | null;
    longitude: number | null;
  };
  /** One code of the fixed rubro list, "" until picked. */
  set_merchant_category: { on: boolean; value: string };
}

export interface AutomationForm {
  name: string;
  /** As typed; "" reads as 0. */
  priority: string;
  matchMode: AutomationMatchMode;
  /** The preset the form started from (null for an automation stored
   *  without one); see inferPreset for what is saved. */
  preset: AutomationPreset | null;
  conditions: ConditionRow[];
  actions: ActionsDraft;
}

/** Spanish labels of the condition fields, in the builder's order. */
/** Provider text clipped to what the schema accepts (maxLength only bounds typing). */
export function clipText(value: string | null | undefined): string {
  return (value ?? "").slice(0, AUTOMATION_TEXT_MAX_LENGTH);
}

export const CONDITION_FIELD_LABELS: Record<ConditionField, string> = {
  description: "Descripción",
  amount: "Monto",
  direction: "Tipo de movimiento",
  currency: "Moneda",
  product: "Producto",
  institution: "Institución",
  product_kind: "Tipo de producto",
  date_range: "Rango de fechas",
  day_of_month: "Día del mes",
  weekday: "Día de la semana",
  location: "Ubicación",
  merchant_category_code: "Rubro del comercio (MCC)",
  category: "Categoría actual",
};

export const ACTION_LABELS: Record<ActionKey, string> = {
  set_category: "Asignar categoría",
  set_description: "Cambiar descripción",
  set_note: "Agregar nota",
  mark_internal_transfer: "Marcar como transferencia interna",
  set_location: "Asignar ubicación",
  set_merchant_category: "Asignar rubro",
};

/** Short labels for the preview's pending-action chips. */
export const ACTION_CHIP_LABELS: Record<ActionKey, string> = {
  set_category: "Categoría",
  set_description: "Descripción",
  set_note: "Nota",
  mark_internal_transfer: "Transferencia interna",
  set_location: "Ubicación",
  set_merchant_category: "Rubro",
};

export const DESCRIPTION_OP_LABELS: Record<DescriptionOp, string> = {
  contains: "contiene",
  exact: "es exactamente",
  starts_with: "empieza con",
  not_contains: "no contiene",
};

export const LOCATION_SUBFIELD_LABELS: Record<LocationSubfield, string> = {
  country: "País",
  city: "Ciudad",
  name: "Lugar",
};

export const LOCATION_OP_LABELS: Record<LocationOp, string> = {
  contains: "contiene",
  exact: "es exactamente",
};

/** The "Dato" choice of a near location condition. */
export const LOCATION_NEAR_LABEL = "Cerca de (mapa)";

/** Quick choices for a near condition's radius, in metres. */
export const NEAR_RADIUS_PRESETS = [100, 250, 500, 1000, 5000] as const;

export const DIRECTION_LABELS: Record<Direction, string> = {
  expense: "Gasto",
  income: "Ingreso",
};

/** ISO weekdays 1..7. */
export const WEEKDAY_LABELS = ["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"];

let keySeq = 0;
function rowKey(): string {
  keySeq += 1;
  return `c${keySeq}`;
}

export function conditionRow(draft: ConditionDraft): ConditionRow {
  return { key: rowKey(), draft };
}

/** A fresh condition of `field` with sensible blanks. */
export function emptyConditionDraft(field: ConditionField): ConditionDraft {
  switch (field) {
    case "description":
      return { field, op: "contains", value: "" };
    case "amount":
      return { field, min: "", max: "", currency: "CLP", abs: false };
    case "direction":
      return { field, value: "expense" };
    case "currency":
    case "product":
    case "institution":
    case "product_kind":
    case "merchant_category_code":
      return { field, values: [] };
    case "weekday":
      return { field, values: [] };
    case "date_range":
    case "day_of_month":
      return { field, from: "", to: "" };
    case "location":
      return {
        field,
        kind: "text",
        subfield: "country",
        op: "exact",
        value: "",
        latitude: null,
        longitude: null,
        radius: String(NEAR_RADIUS_DEFAULT_M),
        label: "",
      };
    case "category":
      return { field, op: "is_empty", values: [] };
  }
}

function numberText(n: number | undefined): string {
  return n === undefined ? "" : String(n);
}

export function conditionToDraft(cond: AutomationCondition): ConditionDraft {
  switch (cond.field) {
    case "description":
    case "direction":
      return { ...cond };
    case "location":
      return cond.op === "near"
        ? {
            field: "location",
            kind: "near",
            op: "exact",
            subfield: "name",
            value: "",
            latitude: cond.latitude,
            longitude: cond.longitude,
            radius: String(cond.radius_m),
            label: cond.label ?? "",
          }
        : {
            ...cond,
            kind: "text",
            latitude: null,
            longitude: null,
            radius: String(NEAR_RADIUS_DEFAULT_M),
            label: "",
          };
    case "amount":
      return {
        field: "amount",
        min: numberText(cond.min),
        max: numberText(cond.max),
        currency: cond.currency,
        abs: cond.abs ?? false,
      };
    case "currency":
    case "product":
    case "institution":
    case "product_kind":
    case "merchant_category_code":
      return { field: cond.field, values: [...cond.values] } as ConditionDraft;
    case "weekday":
      return { field: "weekday", values: [...cond.values] };
    case "date_range":
      return { field: "date_range", from: cond.from ?? "", to: cond.to ?? "" };
    case "day_of_month":
      return {
        field: "day_of_month",
        from: numberText(cond.from),
        to: numberText(cond.to),
      };
    case "category":
      return cond.op === "is_empty"
        ? { field: "category", op: "is_empty", values: [] }
        : { field: "category", op: "in", values: [...cond.values] };
  }
}

/** Chilean thousands groups ("1.000.000"), optionally with a decimal comma. */
const CHILEAN_GROUPED = /^[-+]?[1-9]\d{0,2}(\.\d{3})+(,\d+)?$/;
/** A decimal comma without groups ("1234,56"). */
const DECIMAL_COMMA = /^[-+]?\d+,\d+$/;
/** A plain number, dot as the decimal separator ("1000000", "-1234.56"). */
const PLAIN = /^[-+]?(\d+(\.\d*)?|\.\d+)$/;

/**
 * A number typed by hand, read the Chilean way as well as the plain way:
 * "1.000.000", "-999.999" and "1.234,56" are grouped thousands and a decimal
 * comma; "1000000" and "1234.56" are plain. A dot followed by exactly three
 * digits after a non-zero lead is read as thousands ("1.000" is 1000). Blank
 * is absent (undefined); anything else (or a fraction when `integer`) comes
 * back as the trimmed text, so the schema names the field instead of the
 * value silently disappearing.
 */
export function parseNumberText(
  text: string,
  { integer = false }: { integer?: boolean } = {}
): number | string | undefined {
  const trimmed = text.trim().replace(/\s+/g, "");
  if (trimmed === "") return undefined;
  let normalized: string | null = null;
  if (CHILEAN_GROUPED.test(trimmed)) {
    normalized = trimmed.replace(/\./g, "").replace(",", ".");
  } else if (DECIMAL_COMMA.test(trimmed)) {
    normalized = trimmed.replace(",", ".");
  } else if (PLAIN.test(trimmed)) {
    normalized = trimmed;
  }
  if (normalized === null) return trimmed;
  const n = Number(normalized);
  if (!Number.isFinite(n) || (integer && !Number.isInteger(n))) return trimmed;
  return n;
}

function numberOrRaw(text: string): number | string | undefined {
  return parseNumberText(text);
}

function integerOrRaw(text: string): number | string | undefined {
  return parseNumberText(text, { integer: true });
}

function blankToUndefined(text: string): string | undefined {
  return text.trim() === "" ? undefined : text;
}

/** The draft as the API body's condition (unvalidated). */
export function draftToConditionInput(draft: ConditionDraft): Record<string, unknown> {
  switch (draft.field) {
    case "amount":
      return {
        field: "amount",
        min: numberOrRaw(draft.min),
        max: numberOrRaw(draft.max),
        currency: draft.currency,
        ...(draft.abs ? { abs: true } : {}),
      };
    case "date_range":
      return {
        field: "date_range",
        from: blankToUndefined(draft.from),
        to: blankToUndefined(draft.to),
      };
    case "day_of_month":
      return {
        field: "day_of_month",
        from: integerOrRaw(draft.from),
        to: integerOrRaw(draft.to),
      };
    case "category":
      return draft.op === "is_empty"
        ? { field: "category", op: "is_empty" }
        : { field: "category", op: "in", values: draft.values };
    case "location":
      return draft.kind === "near"
        ? {
            field: "location",
            op: "near",
            latitude: draft.latitude ?? undefined,
            longitude: draft.longitude ?? undefined,
            radius_m: integerOrRaw(draft.radius),
            label: blankToUndefined(draft.label),
          }
        : { field: "location", subfield: draft.subfield, op: draft.op, value: draft.value };
    default:
      return { ...draft };
  }
}

function actionsDraft(actions: AutomationActions = {}): ActionsDraft {
  return {
    set_category: {
      on: actions.set_category !== undefined,
      value: actions.set_category ?? "",
    },
    set_description: {
      on: actions.set_description !== undefined,
      value: actions.set_description ?? "",
    },
    set_note: { on: actions.set_note !== undefined, value: actions.set_note ?? "" },
    mark_internal_transfer: { on: actions.mark_internal_transfer === true },
    set_location: {
      on: actions.set_location !== undefined,
      name: actions.set_location?.name ?? "",
      city: actions.set_location?.city ?? "",
      country: actions.set_location?.country ?? "",
      latitude: actions.set_location?.latitude ?? null,
      longitude: actions.set_location?.longitude ?? null,
    },
    set_merchant_category: {
      on: actions.set_merchant_category !== undefined,
      value: actions.set_merchant_category ?? "",
    },
  };
}

/** The actions toggled on, as the API body's actions (unvalidated). */
export function actionsToInput(actions: ActionsDraft): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (actions.set_category.on) out.set_category = actions.set_category.value;
  if (actions.set_description.on) out.set_description = actions.set_description.value;
  if (actions.set_note.on) out.set_note = actions.set_note.value;
  if (actions.mark_internal_transfer.on) out.mark_internal_transfer = true;
  if (actions.set_location.on) {
    // Blank parts are left out; all blank and no pin fails as "set at
    // least one".
    const { name, city, country, latitude, longitude } = actions.set_location;
    const location: Record<string, string | number> = {};
    if (name.trim()) location.name = name;
    if (city.trim()) location.city = city;
    if (country.trim()) location.country = country;
    if (latitude !== null && longitude !== null) {
      location.latitude = latitude;
      location.longitude = longitude;
    }
    out.set_location = location;
  }
  if (actions.set_merchant_category.on) {
    out.set_merchant_category = actions.set_merchant_category.value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

/** The blank form a preset opens with: one description condition and the
 *  preset's action switched on (none for a custom one). */
export function presetForm(
  preset: AutomationPreset,
  init: { description?: string; categoryId?: string; op?: DescriptionOp; priority?: number } = {}
): AutomationForm {
  const op: DescriptionOp = init.op ?? (preset === "alias" ? "exact" : "contains");
  const actions = actionsDraft();
  if (preset === "alias") actions.set_description.on = true;
  if (preset === "category") {
    actions.set_category = { on: true, value: init.categoryId ?? "" };
  }
  if (preset === "internal_transfer") actions.mark_internal_transfer.on = true;
  return {
    name: "",
    priority: String(init.priority ?? 0),
    matchMode: "all",
    preset,
    conditions: [
      conditionRow({ field: "description", op, value: init.description ?? "" }),
    ],
    actions,
  };
}

export function formFromAutomation(automation: ApiAutomation): AutomationForm {
  return {
    name: automation.name,
    priority: String(automation.priority),
    matchMode: automation.matchMode,
    preset: automation.preset,
    conditions: automation.conditions.map((c) => conditionRow(conditionToDraft(c))),
    actions: actionsDraft(automation.actions),
  };
}

/** The rows with one row's draft replaced (by its stable key). Callers apply
 *  it to the latest state, so a late map lookup in one row never reverts
 *  edits made meanwhile to the others. */
export function replaceConditionDraft(
  rows: readonly ConditionRow[],
  key: string,
  draft: ConditionDraft
): ConditionRow[] {
  return rows.map((r) => (r.key === key ? { ...r, draft } : r));
}

/** The definition as the API body takes it (unvalidated). */
export function formToDefinitionInput(form: AutomationForm) {
  return {
    matchMode: form.matchMode,
    priority: integerOrRaw(form.priority) ?? 0,
    conditions: form.conditions.map((row) => draftToConditionInput(row.draft)),
    actions: actionsToInput(form.actions),
  };
}

/** The preset to save: the one the form started from while the definition
 *  still has its shape, "custom" once it grew past it, so the list's badge
 *  never claims a simple alias for something that does more; null stays null
 *  (an automation stored without a preset gets no badge). */
export function inferPreset(
  chosen: AutomationPreset | null,
  definition: Pick<AutomationDefinition, "matchMode" | "conditions" | "actions">
): AutomationPreset | null {
  if (chosen === null) return null;
  const keys = ACTION_KEYS.filter((k) => definition.actions[k] !== undefined);
  const fields = definition.conditions.map((c) => c.field);
  const onlyAction = (key: ActionKey) => keys.length === 1 && keys[0] === key;
  const descriptionOnly = fields.length === 1 && fields[0] === "description";
  switch (chosen) {
    case "alias":
      return onlyAction("set_description") &&
        definition.matchMode === "all" &&
        fields[0] === "description" &&
        (fields.length === 1 || (fields.length === 2 && fields[1] === "amount"))
        ? "alias"
        : "custom";
    case "category":
      return onlyAction("set_category") && descriptionOnly ? "category" : "custom";
    case "internal_transfer":
      return onlyAction("mark_internal_transfer") && descriptionOnly
        ? "internal_transfer"
        : "custom";
    case "custom":
      return "custom";
  }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/** One failure, keyed by the API's path form (`conditions[0].min`). */
export interface FormIssue {
  path: string;
  message: string;
}

/** `["conditions", 0, "min"]` -> `conditions[0].min` (as lib/api/validation). */
export function issuePath(path: readonly PropertyKey[]): string {
  return path.reduce<string>((out, key) => {
    if (typeof key === "number") return `${out}[${key}]`;
    return out ? `${out}.${String(key)}` : String(key);
  }, "");
}

const MESSAGES: Record<string, string> = {
  "Must not be blank": "No puede quedar vacío",
  "Must list at least one value": "Elige al menos un valor",
  "Set a minimum, a maximum or both": "Indica un mínimo, un máximo o ambos",
  "Must be greater than or equal to min": "Debe ser mayor o igual al mínimo",
  "Set a start date, an end date or both": "Indica una fecha de inicio, de término o ambas",
  "Must be on or after from": "Debe ser igual o posterior a la fecha de inicio",
  "Set a first day, a last day or both": "Indica un primer día, un último día o ambos",
  "Must be greater than or equal to from": "Debe ser mayor o igual al primer día",
  "Add at least one condition": "Agrega al menos una condición",
  "Set at least one action": "Activa al menos una acción",
  "Set a place, a city, a country or a pin":
    "Indica un lugar, una ciudad, un país o un punto en el mapa",
  "Set both latitude and longitude": "Indica latitud y longitud",
  "Expected a coordinate": "Elige un punto en el mapa",
  "Expected a YYYY-MM-DD date": "Fecha inválida",
  "Must be on or after 1000-01-01": "La fecha debe ser desde el año 1000",
  "Expected a uuid": "Elige un valor válido",
  "Expected a 4-digit merchant category code or a rubro group":
    "Elige un rubro de la lista o un código MCC de 4 dígitos",
};

/** Spanish refusals the API writes itself (lib/automations/db), passed on. */
const SPANISH_MESSAGES = new Set([
  "El producto no existe",
  "La categoría no existe",
  "El rubro no existe",
  "El grupo de rubros no existe",
]);

/** zod's generic range messages in Spanish: "Too small: expected number to
 *  be >=1" -> "Debe ser al menos 1", and the string length ones. */
function rangeMessage(message: string): string | null {
  const m = /^Too (small|big): expected (\w+) to (?:be|have) ([<>]=?)\s*([-\d.e+]+)( characters| items)?/.exec(
    message
  );
  if (!m) return null;
  const [, , kind, op, raw, unit] = m;
  const n = Number(raw).toLocaleString("es-CL");
  const strict = op.length === 1;
  if (unit === " characters" || kind === "string") {
    return op.startsWith(">") ? `Debe tener al menos ${n} caracteres` : `Máximo ${n} caracteres`;
  }
  if (unit === " items" || kind === "array") {
    return op.startsWith(">") ? `Agrega al menos ${n}` : `Máximo ${n} elementos`;
  }
  if (op.startsWith(">")) return strict ? `Debe ser mayor que ${n}` : `Debe ser al menos ${n}`;
  return strict ? `Debe ser menor que ${n}` : `Debe ser como máximo ${n}`;
}

/** A Spanish message for a schema failure, by path where the English one
 *  would read oddly (a blank picker fails as "Expected a uuid"). */
export function issueMessage(path: string, message: string): string {
  if (path === "actions.set_category" && message === "Expected a uuid") {
    return "Elige una categoría";
  }
  if (
    path === "actions.set_merchant_category" &&
    message === "Expected a 4-digit merchant category code"
  ) {
    return "Elige un rubro";
  }
  if (/^conditions\[\d+\]\.values\[\d+\]$/.test(path) && message === "Expected a uuid") {
    return "Elige una categoría válida";
  }
  if (/^conditions\[\d+\]\.radius_m$/.test(path) && /^Invalid input: expected (number|int)/i.test(message)) {
    return "Indica el radio en metros (número entero)";
  }
  if (MESSAGES[message]) return MESSAGES[message];
  const range = rangeMessage(message);
  if (range) return range;
  if (/expected (number|int)/i.test(message)) return "Debe ser un número";
  if (/^Too (small|big)/.test(message)) return "Valor fuera de rango";
  // Server-side refusals already in Spanish pass through; anything else
  // (an English message no rule above maps) gets a generic one.
  if (SPANISH_MESSAGES.has(message) || /[áéíóúñ¿¡]/i.test(message)) return message;
  return "Valor inválido";
}

export function toFormIssues(error: z.ZodError): FormIssue[] {
  return error.issues.map((issue) => {
    const path = issuePath(issue.path);
    return { path, message: issueMessage(path, issue.message) };
  });
}

/** Read a 400 `{ error, field, issues }` body into form issues. */
export function apiIssues(body: unknown): FormIssue[] {
  if (!body || typeof body !== "object") return [];
  const { issues, error } = body as { issues?: unknown; error?: unknown };
  if (Array.isArray(issues)) {
    return issues
      .filter(
        (i): i is FormIssue =>
          !!i && typeof i.path === "string" && typeof i.message === "string"
      )
      .map((i) => ({ path: i.path, message: issueMessage(i.path, i.message) }));
  }
  return typeof error === "string" ? [{ path: "", message: error }] : [];
}

/** The issues at `prefix` or under it (`conditions[0]` covers
 *  `conditions[0].min`), first message only per path. */
export function issuesAt(issues: readonly FormIssue[], prefix: string): FormIssue[] {
  return issues.filter(
    (i) =>
      i.path === prefix ||
      i.path.startsWith(`${prefix}.`) ||
      i.path.startsWith(`${prefix}[`)
  );
}

/** The definition when the form holds a valid one (for the preview). */
export function parseFormDefinition(
  form: AutomationForm
): { ok: true; definition: AutomationDefinition } | { ok: false; issues: FormIssue[] } {
  const parsed = automationDefinitionSchema.safeParse(formToDefinitionInput(form));
  return parsed.success
    ? { ok: true, definition: parsed.data }
    : { ok: false, issues: toFormIssues(parsed.error) };
}

/** The name a nameless automation gets: "<description> → <result>" while it
 *  keeps its preset's shape (as the preset builders name theirs), else its
 *  summary. */
export function defaultName(
  preset: AutomationPreset | null,
  definition: AutomationDefinition,
  lookups: SummaryLookups = {}
): string {
  const first = definition.conditions[0];
  const { actions } = definition;
  if (first?.field === "description" && definition.conditions.length === 1) {
    if (preset === "alias" && actions.set_description !== undefined) {
      return clipName(`${first.value} → ${actions.set_description}`);
    }
    if (preset === "category" && actions.set_category !== undefined) {
      const category = lookups.categoryName?.(actions.set_category);
      return clipName(category ? `${first.value} → ${category}` : first.value);
    }
    if (preset === "internal_transfer") {
      return clipName(`${first.value} → Transferencia interna`);
    }
  }
  return clipName(summarizeAutomation(definition, lookups));
}

/** The POST/PATCH body fields, or the issues to show. A blank name takes
 *  defaultName, so a quick alias needs no name of its own. */
export function buildAutomationBody(
  form: AutomationForm,
  lookups: SummaryLookups = {}
):
  | {
      ok: true;
      body: {
        name: string;
        matchMode: AutomationMatchMode;
        priority: number;
        conditions: AutomationCondition[];
        actions: AutomationActions;
        preset: AutomationPreset | null;
      };
    }
  | { ok: false; issues: FormIssue[] } {
  const definition = parseFormDefinition(form);
  if (!definition.ok) {
    return { ok: false, issues: definition.issues };
  }
  const name =
    form.name.trim() ||
    defaultName(inferPreset(form.preset, definition.definition), definition.definition, lookups);
  const parsed = createAutomationSchema.safeParse({
    ...formToDefinitionInput(form),
    name,
  });
  if (!parsed.success) return { ok: false, issues: toFormIssues(parsed.error) };
  const { matchMode, priority, conditions, actions } = parsed.data;
  return {
    ok: true,
    body: {
      name: parsed.data.name,
      matchMode,
      priority,
      conditions,
      actions,
      preset: inferPreset(form.preset, parsed.data),
    },
  };
}
