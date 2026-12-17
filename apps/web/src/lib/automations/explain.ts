// Spanish readings of the preview's outcomes: one line per action over every
// match ("Asignar categoría: cambiaría en 3 · 41 editadas a mano · ..."), the
// short reason a sample row's chip shows, and the priority that would win
// every outranked row.

import { AUTOMATION_PRIORITY_MAX, type ActionKey, type ActionOutcome, type ActionSummary, type BlockReason } from "./schema";
import { ACTION_LABELS } from "./form";

function count(n: number): string {
  return n.toLocaleString("es-CL");
}

/** "N <reason>" for a blocked count, outranked aside. */
const REASON_COUNT: Record<Exclude<BlockReason, "outranked">, (n: number) => string> = {
  no_match: (n) => `${count(n)} no coinciden`,
  same_value: (n) => `${count(n)} ya ${n === 1 ? "lo tiene" : "lo tienen"}`,
  overridden_by_custom_description: (n) =>
    `${count(n)} con descripción personalizada (se muestra esa)`,
  manual: (n) => `${count(n)} ${n === 1 ? "editada" : "editadas"} a mano`,
  not_empty: (n) => `${count(n)} ya ${n === 1 ? "tiene" : "tienen"} un valor`,
  missing_category: (n) => `${count(n)} sin efecto: la categoría ya no existe`,
  source_code: (n) => `${count(n)} con rubro informado por la red de la tarjeta`,
  unknown_merchant_category: (n) => `${count(n)} sin efecto: el rubro ya no existe`,
};

/** A chip's short reason. */
export const REASON_SHORT: Record<BlockReason, string> = {
  no_match: "no coincide",
  same_value: "sin cambio",
  overridden_by_custom_description: "descripción personalizada",
  outranked: "otra regla",
  manual: "editada a mano",
  not_empty: "ya tiene valor",
  missing_category: "categoría no existe",
  source_code: "rubro informado",
  unknown_merchant_category: "rubro no existe",
};

/** The reason in full, for a chip's tooltip. */
export function outcomeTitle(outcome: ActionOutcome): string {
  if (outcome.pending) return "Cambiaría";
  switch (outcome.reason) {
    case "outranked":
      return outcome.automationName
        ? `Lo define "${outcome.automationName}" (prioridad ${outcome.automationPriority ?? 0})`
        : "Lo define otra automatización de mayor prioridad";
    case "same_value":
      return "Ya tiene ese valor";
    case "overridden_by_custom_description":
      return "Tiene una descripción personalizada, que es la que se muestra";
    case "manual":
      return "Editado a mano: las automatizaciones no lo cambian";
    case "not_empty":
      return "Ya tiene un valor; solo se completan campos vacíos";
    case "missing_category":
      return "La categoría ya no existe";
    case "source_code":
      return "La red de la tarjeta ya informa su rubro, que es el que vale";
    case "unknown_merchant_category":
      return "El rubro ya no existe";
    case "no_match":
      return "No coincide con las condiciones";
  }
}

/** One action over every match, e.g.
 *  Asignar categoría: cambiaría en 3 · 41 editadas a mano · 9 las define "X" (prioridad 167) */
export function describeActionSummary(key: ActionKey, summary: ActionSummary): string {
  const parts = [
    summary.pending === 0 ? "no cambiaría ninguna" : `cambiaría en ${count(summary.pending)}`,
  ];
  for (const [reason, n] of Object.entries(summary.blocked) as [BlockReason, number][]) {
    if (!n) continue;
    if (reason !== "outranked") {
      parts.push(REASON_COUNT[reason](n));
      continue;
    }
    const [top, ...rest] = summary.outranking;
    if (top && rest.length === 0) {
      parts.push(`${count(n)} las define "${top.name}" (prioridad ${top.priority})`);
    } else if (top) {
      const named = summary.outranking
        .map((a) => `"${a.name}" (prioridad ${a.priority})`)
        .join(", ");
      parts.push(`${count(n)} las definen otras de mayor prioridad: ${named}`);
    } else {
      parts.push(`${count(n)} las define otra automatización de mayor prioridad`);
    }
  }
  return `${ACTION_LABELS[key]}: ${parts.join(" · ")}`;
}

/** The priority that outranks every automation outranking any action, or
 *  null when none outranks or `current` already does. */
export function priorityToWin(
  summaries: Partial<Record<ActionKey, ActionSummary>>,
  current: number
): number | null {
  let max: number | null = null;
  for (const summary of Object.values(summaries)) {
    if (summary?.outrankingMaxPriority == null) continue;
    max = Math.max(max ?? summary.outrankingMaxPriority, summary.outrankingMaxPriority);
  }
  if (max === null) return null;
  // Equal priority still loses to an older automation, so one more is needed.
  const target = Math.min(max + 1, AUTOMATION_PRIORITY_MAX);
  return target > current ? target : null;
}
