// Preset builders: the three shapes the old pages offered, as automation
// drafts the builder can prefill and the routes can save. A preset is only a
// UI hint (`automations.preset`); the matching never reads it.

import type {
  AutomationActions,
  AutomationCondition,
  AutomationMatchMode,
  AutomationPreset,
} from "./schema";
import { AUTOMATION_NAME_MAX_LENGTH, trimSpaces } from "./schema";

/** A generated name, cut to fit the name column's limit. */
export function clipName(name: string): string {
  return name.length > AUTOMATION_NAME_MAX_LENGTH
    ? `${name.slice(0, AUTOMATION_NAME_MAX_LENGTH - 1)}…`
    : name;
}

/** An unsaved automation: what POST /api/automations takes, minus the flags. */
export interface AutomationDraft {
  name: string;
  preset: AutomationPreset;
  matchMode: AutomationMatchMode;
  conditions: AutomationCondition[];
  actions: AutomationActions;
  priority: number;
}

/** Spanish labels of the presets, in picker order. */
export const PRESET_LABELS: Record<AutomationPreset, string> = {
  alias: "Alias de descripción",
  category: "Regla de categoría",
  internal_transfer: "Transferencia interna",
  custom: "Personalizada",
};

/** Rename a scraped description: `description` (exact by default) ->
 *  set_description, optionally only within an amount range in `currency`. */
export function aliasPreset(input: {
  description: string;
  alias: string;
  op?: "exact" | "contains";
  amount?: { min?: number; max?: number; currency: string };
  priority?: number;
}): AutomationDraft {
  const description = trimSpaces(input.description);
  const alias = trimSpaces(input.alias);
  const conditions: AutomationCondition[] = [
    { field: "description", op: input.op ?? "exact", value: description },
  ];
  if (input.amount && (input.amount.min !== undefined || input.amount.max !== undefined)) {
    conditions.push({
      field: "amount",
      min: input.amount.min,
      max: input.amount.max,
      currency: input.amount.currency.trim().toUpperCase(),
    });
  }
  return {
    name: clipName(`${description} → ${alias}`),
    preset: "alias",
    matchMode: "all",
    conditions,
    actions: { set_description: alias },
    priority: input.priority ?? 0,
  };
}

/** Categorize by description: `description` (contains by default, as the old
 *  keyword rules) -> set_category. `categoryName` only names the draft. */
export function categoryPreset(input: {
  description: string;
  categoryId: string;
  categoryName?: string;
  op?: "contains" | "exact";
  priority?: number;
}): AutomationDraft {
  const description = trimSpaces(input.description);
  return {
    name: clipName(
      input.categoryName ? `${description} → ${input.categoryName}` : description
    ),
    preset: "category",
    matchMode: "all",
    conditions: [{ field: "description", op: input.op ?? "contains", value: description }],
    actions: { set_category: input.categoryId.toLowerCase() },
    priority: input.priority ?? 0,
  };
}

/** Flag as an internal transfer every row whose description contains it. */
export function internalTransferPreset(input: {
  description: string;
  priority?: number;
}): AutomationDraft {
  const description = trimSpaces(input.description);
  return {
    name: clipName(`${description} → Transferencia interna`),
    preset: "internal_transfer",
    matchMode: "all",
    conditions: [{ field: "description", op: "contains", value: description }],
    actions: { mark_internal_transfer: true },
    priority: input.priority ?? 0,
  };
}
