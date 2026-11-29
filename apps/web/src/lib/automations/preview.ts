// The preview's shaping, pure so it unit-tests without a database: V052's
// automation_action_outcomes JSON into ActionOutcome, and the per-action,
// per-reason row counts into ActionSummary.

import {
  ACTION_KEYS,
  BLOCK_REASONS,
  type ActionKey,
  type ActionOutcome,
  type ActionSummary,
  type AutomationActions,
  type BlockReason,
} from "./schema";

/** How many outranking automations an action's summary lists. */
export const OUTRANKING_LIST_MAX = 3;

const isActionKey = (v: unknown): v is ActionKey =>
  typeof v === "string" && (ACTION_KEYS as readonly string[]).includes(v);
const isReason = (v: unknown): v is BlockReason =>
  typeof v === "string" && (BLOCK_REASONS as readonly string[]).includes(v);

/** One `{action, pending, reason?, automation_*?}` from SQL, camelCased; null
 *  for anything unrecognised. */
export function toActionOutcome(raw: unknown): ActionOutcome | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (!isActionKey(o.action)) return null;
  if (o.pending === true) return { action: o.action, pending: true };
  if (!isReason(o.reason)) return null;
  const out: ActionOutcome = { action: o.action, pending: false, reason: o.reason };
  if (typeof o.automation_id === "string") out.automationId = o.automation_id;
  if (typeof o.automation_name === "string") out.automationName = o.automation_name;
  if (typeof o.automation_priority === "number") out.automationPriority = o.automation_priority;
  return out;
}

export function toActionOutcomes(raw: unknown): ActionOutcome[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(toActionOutcome).filter((o): o is ActionOutcome => o !== null);
}

/** A row of the grouped count: one action, one outcome ("pending" or a
 *  reason) and, for outranked, the automation that wins. */
export interface OutcomeGroup {
  action: string;
  reason: string;
  automationId: string | null;
  automationName: string | null;
  automationPriority: number | null;
  n: number;
}

/** Every action of `actions` with its pending and blocked counts and the
 *  automations that outrank it (most rows first, then highest priority). */
export function summarizeOutcomes(
  actions: AutomationActions,
  groups: readonly OutcomeGroup[]
): Partial<Record<ActionKey, ActionSummary>> {
  const out: Partial<Record<ActionKey, ActionSummary>> = {};
  for (const key of ACTION_KEYS) {
    if (actions[key] === undefined) continue;
    out[key] = { pending: 0, blocked: {}, outranking: [], outrankingMaxPriority: null };
  }
  for (const g of groups) {
    if (!isActionKey(g.action)) continue;
    const summary = out[g.action];
    if (!summary) continue;
    if (g.reason === "pending") {
      summary.pending += g.n;
      continue;
    }
    if (!isReason(g.reason)) continue;
    summary.blocked[g.reason] = (summary.blocked[g.reason] ?? 0) + g.n;
    if (g.reason === "outranked" && g.automationId) {
      const priority = g.automationPriority ?? 0;
      const known = summary.outranking.find((a) => a.id === g.automationId);
      if (known) known.count += g.n;
      else {
        summary.outranking.push({
          id: g.automationId,
          name: g.automationName ?? "",
          priority,
          count: g.n,
        });
      }
      summary.outrankingMaxPriority = Math.max(summary.outrankingMaxPriority ?? priority, priority);
    }
  }
  for (const summary of Object.values(out)) {
    summary.outranking.sort((a, b) => b.count - a.count || b.priority - a.priority);
    summary.outranking = summary.outranking.slice(0, OUTRANKING_LIST_MAX);
  }
  return out;
}
