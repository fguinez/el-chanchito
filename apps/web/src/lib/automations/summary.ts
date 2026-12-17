// A one-line Spanish reading of an automation for the list, e.g.
//   Descripción contiene "X" y día del mes 1 a 5 → Categoría Y, Nota "Z"
// Ids (categories, products) are named through the lookups the caller passes;
// an unknown id reads as such instead of failing.

import { KIND_INFO, type ProductKind } from "@chanchito/product-model";
import { groupSlugOf, wholeGroupText } from "@/lib/merchant-category";
import type {
  AutomationActions,
  AutomationCondition,
  AutomationMatchMode,
} from "./schema";

export interface SummaryLookups {
  categoryName?: (id: string) => string | undefined;
  productName?: (id: string) => string | undefined;
  institutionName?: (slug: string) => string | undefined;
  /** A merchant category code's Spanish label (GET /api/merchant-categories). */
  merchantCategoryLabel?: (code: string) => string | undefined;
  /** A rubro group's name, by slug (GET /api/merchant-categories). */
  merchantCategoryGroupName?: (slug: string) => string | undefined;
}

const WEEKDAYS = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"];

const DESCRIPTION_OP_LABELS = {
  exact: "es",
  contains: "contiene",
  starts_with: "empieza con",
  not_contains: "no contiene",
} as const;

const LOCATION_LABELS = { country: "País", city: "Ciudad", name: "Lugar" } as const;

/** A radius for people: "500 m", "1,5 km". */
export function formatRadius(meters: number): string {
  if (meters < 1000) return `${meters.toLocaleString("es-CL")} m`;
  return `${(meters / 1000).toLocaleString("es-CL", { maximumFractionDigits: 1 })} km`;
}

/** "-33.000000, -70.000000": the 6 decimals the coordinates keep. */
function point(latitude: number, longitude: number): string {
  return `${latitude.toFixed(6)}, ${longitude.toFixed(6)}`;
}

/** Longest quoted text a summary shows before cutting it. */
const QUOTE_MAX = 40;

function quote(value: string): string {
  const cut = value.length > QUOTE_MAX ? `${value.slice(0, QUOTE_MAX - 1)}…` : value;
  return `"${cut}"`;
}

/** "a", "a o b", "a, b o c". */
function either(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} o ${items[items.length - 1]}`;
}

function amount(n: number, currency: string): string {
  return `${n.toLocaleString("es-CL", { maximumFractionDigits: 2 })} ${currency}`;
}

/** YYYY-MM-DD -> DD-MM-YYYY, read off the string (no time zone). */
function day(iso: string): string {
  const [y, m, d] = iso.split("-");
  return `${d}-${m}-${y}`;
}

function between<T>(
  from: T | undefined,
  to: T | undefined,
  show: (v: T) => string
): string {
  if (from !== undefined && to !== undefined) {
    return from === to ? show(from) : `entre ${show(from)} y ${show(to)}`;
  }
  return from !== undefined ? `desde ${show(from)}` : `hasta ${show(to as T)}`;
}

/** One condition in Spanish, capitalized. */
export function describeCondition(
  cond: AutomationCondition,
  lookups: SummaryLookups = {}
): string {
  switch (cond.field) {
    case "description":
      return `Descripción ${DESCRIPTION_OP_LABELS[cond.op]} ${quote(cond.value)}`;
    case "amount": {
      const label = cond.abs ? "Monto absoluto" : "Monto";
      const show = (n: number) => amount(n, cond.currency);
      if (cond.min !== undefined && cond.max !== undefined) {
        return cond.min === cond.max
          ? `${label} igual a ${show(cond.min)}`
          : `${label} entre ${show(cond.min)} y ${show(cond.max)}`;
      }
      return cond.min !== undefined
        ? `${label} desde ${show(cond.min)}`
        : `${label} hasta ${show(cond.max as number)}`;
    }
    case "direction":
      return cond.value === "expense" ? "Es un gasto" : "Es un ingreso";
    case "currency":
      return `Moneda ${either(cond.values)}`;
    case "product":
      return `Producto ${either(
        cond.values.map((id) => lookups.productName?.(id) ?? "desconocido")
      )}`;
    case "institution":
      return `Institución ${either(
        cond.values.map((slug) => lookups.institutionName?.(slug) ?? slug)
      )}`;
    case "product_kind":
      return `Tipo de producto ${either(
        cond.values.map((kind) => KIND_INFO[kind as ProductKind]?.labelEs ?? kind)
      )}`;
    case "date_range":
      return `Fecha ${between(cond.from, cond.to, day)}`;
    case "day_of_month": {
      const { from, to } = cond;
      if (from !== undefined && to !== undefined) {
        return from === to ? `Día del mes ${from}` : `Día del mes ${from} a ${to}`;
      }
      return from !== undefined ? `Día del mes desde el ${from}` : `Día del mes hasta el ${to}`;
    }
    case "weekday":
      return `Día de la semana ${either(
        [...cond.values].sort((a, b) => a - b).map((d) => WEEKDAYS[d - 1] ?? String(d))
      )}`;
    case "location":
      if (cond.op === "near") {
        return `A menos de ${formatRadius(cond.radius_m)} de ${
          cond.label ? quote(cond.label) : point(cond.latitude, cond.longitude)
        }`;
      }
      return `${LOCATION_LABELS[cond.subfield]} ${
        cond.op === "exact" ? "es" : "contiene"
      } ${quote(cond.value)}`;
    case "merchant_category_code":
      return `Rubro ${either(
        cond.values.map((value) => {
          const slug = groupSlugOf(value);
          if (slug === null) return lookups.merchantCategoryLabel?.(value) ?? value;
          return wholeGroupText(lookups.merchantCategoryGroupName?.(slug) ?? slug);
        })
      )}`;
    case "category":
      return cond.op === "is_empty"
        ? "Sin categoría"
        : `Categoría ${either(
            cond.values.map((id) => lookups.categoryName?.(id) ?? "desconocida")
          )}`;
  }
}

/** The actions in Spanish, in a fixed order, comma separated. */
export function describeActions(
  actions: AutomationActions,
  lookups: SummaryLookups = {}
): string {
  const parts: string[] = [];
  if (actions.set_category !== undefined) {
    parts.push(
      `Categoría ${lookups.categoryName?.(actions.set_category) ?? "desconocida"}`
    );
  }
  if (actions.set_description !== undefined) {
    parts.push(`Descripción ${quote(actions.set_description)}`);
  }
  if (actions.set_note !== undefined) {
    parts.push(`Nota ${quote(actions.set_note)}`);
  }
  if (actions.mark_internal_transfer) {
    parts.push("Transferencia interna");
  }
  if (actions.set_location !== undefined) {
    const { name, city, country, latitude, longitude } = actions.set_location;
    const where = [name, city, country].filter((p): p is string => !!p).join(", ");
    const pinned = latitude !== undefined && longitude !== undefined;
    if (!where && pinned) {
      parts.push(`Ubicación ${point(latitude, longitude)}`);
    } else {
      parts.push(`Ubicación ${quote(where)}${pinned ? " con pin" : ""}`);
    }
  }
  if (actions.set_merchant_category !== undefined) {
    const code = actions.set_merchant_category;
    parts.push(`Rubro ${lookups.merchantCategoryLabel?.(code) ?? code}`);
  }
  return parts.join(", ");
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/** The conditions joined by "y" (all) or "o" (any), then "→" and the actions. */
export function summarizeAutomation(
  definition: {
    matchMode: AutomationMatchMode;
    conditions: AutomationCondition[];
    actions: AutomationActions;
  },
  lookups: SummaryLookups = {}
): string {
  const joiner = definition.matchMode === "any" ? " o " : " y ";
  const conditions = definition.conditions
    .map((cond, i) => {
      const text = describeCondition(cond, lookups);
      return i === 0 ? text : lowerFirst(text);
    })
    .join(joiner);
  return `${conditions} → ${describeActions(definition.actions, lookups)}`;
}
