import { describe, expect, it } from "vitest";
import type { ActionSummary } from "@/lib/automations";
import { summarizeOutcomes, toActionOutcomes } from "@/lib/automations/preview";
import {
  describeActionSummary,
  outcomeTitle,
  priorityToWin,
} from "@/lib/automations/explain";

// The preview's shaping and its Spanish readings. Ids and names are synthetic.

const A = "44444444-4444-4444-8444-444444444444";
const B = "55555555-5555-4555-8555-555555555555";

function group(
  action: string,
  reason: string,
  n: number,
  winner?: { id: string; name: string; priority: number }
) {
  return {
    action,
    reason,
    n,
    automationId: winner?.id ?? null,
    automationName: winner?.name ?? null,
    automationPriority: winner?.priority ?? null,
  };
}

describe("toActionOutcomes", () => {
  it("camelCases SQL outcomes and drops unknown ones", () => {
    expect(
      toActionOutcomes([
        { action: "set_category", pending: true },
        {
          action: "set_note",
          pending: false,
          reason: "outranked",
          automation_id: A,
          automation_name: "Regla de prueba",
          automation_priority: 7,
        },
        { action: "set_note", pending: false, reason: "who_knows" },
        { action: "nope", pending: true },
      ])
    ).toEqual([
      { action: "set_category", pending: true },
      {
        action: "set_note",
        pending: false,
        reason: "outranked",
        automationId: A,
        automationName: "Regla de prueba",
        automationPriority: 7,
      },
    ]);
    expect(toActionOutcomes(null)).toEqual([]);
  });
});

describe("summarizeOutcomes", () => {
  it("counts per action and reason, and ranks the outranking automations", () => {
    const summary = summarizeOutcomes({ set_category: A, set_note: "nota" }, [
      group("set_category", "pending", 3),
      group("set_category", "manual", 41),
      group("set_category", "outranked", 2, { id: A, name: "Uno", priority: 5 }),
      group("set_category", "outranked", 7, { id: B, name: "Dos", priority: 167 }),
      group("mark_internal_transfer", "pending", 9),
    ]);
    expect(summary).toEqual({
      set_category: {
        pending: 3,
        blocked: { manual: 41, outranked: 9 },
        outranking: [
          { id: B, name: "Dos", priority: 167, count: 7 },
          { id: A, name: "Uno", priority: 5, count: 2 },
        ],
        outrankingMaxPriority: 167,
      },
      set_note: { pending: 0, blocked: {}, outranking: [], outrankingMaxPriority: null },
    });
  });

  it("keeps the max priority past the listed few", () => {
    const groups = [1, 2, 3, 4].map((p) =>
      group("set_note", "outranked", 10 - p, {
        id: `${p}0000000-0000-4000-8000-000000000000`,
        name: `R${p}`,
        priority: p * 10,
      })
    );
    const { set_note } = summarizeOutcomes({ set_note: "x" }, groups);
    expect(set_note?.outranking).toHaveLength(3);
    expect(set_note?.outrankingMaxPriority).toBe(40);
  });
});

describe("explanations", () => {
  const summary: ActionSummary = {
    pending: 3,
    blocked: { manual: 41, outranked: 9 },
    outranking: [{ id: B, name: "sii → Bancos", priority: 167, count: 9 }],
    outrankingMaxPriority: 167,
  };

  it("reads one line per action", () => {
    expect(describeActionSummary("set_category", summary)).toBe(
      'Asignar categoría: cambiaría en 3 · 41 editadas a mano · 9 las define "sii → Bancos" (prioridad 167)'
    );
    expect(
      describeActionSummary("set_location", {
        pending: 0,
        blocked: { not_empty: 1 },
        outranking: [],
        outrankingMaxPriority: null,
      })
    ).toBe("Asignar ubicación: no cambiaría ninguna · 1 ya tiene un valor");
  });

  it("explains a rubro blocked by the source's code", () => {
    const summary: ActionSummary = {
      pending: 1,
      blocked: { source_code: 2 },
      outranking: [],
      outrankingMaxPriority: null,
    };

    const line = describeActionSummary("set_merchant_category", summary);
    const title = outcomeTitle({
      action: "set_merchant_category",
      pending: false,
      reason: "source_code",
    });

    expect(line).toBe(
      "Asignar rubro: cambiaría en 1 · 2 con rubro informado por la red de la tarjeta"
    );
    expect(title).toBe("La red de la tarjeta ya informa su rubro, que es el que vale");
  });

  it("reads the rubro reasons from SQL", () => {
    const raw = [
      { action: "set_merchant_category", pending: false, reason: "source_code" },
      { action: "set_merchant_category", pending: false, reason: "unknown_merchant_category" },
    ];

    const outcomes = toActionOutcomes(raw);

    expect(outcomes.map((o) => !o.pending && o.reason)).toEqual([
      "source_code",
      "unknown_merchant_category",
    ]);
  });

  it("names the automation that outranks a row", () => {
    expect(
      outcomeTitle({
        action: "set_category",
        pending: false,
        reason: "outranked",
        automationName: "sii → Bancos",
        automationPriority: 167,
      })
    ).toBe('Lo define "sii → Bancos" (prioridad 167)');
  });

  it("offers the priority one above every outranking automation", () => {
    expect(priorityToWin({ set_category: summary }, 0)).toBe(168);
    expect(priorityToWin({ set_category: summary }, 168)).toBeNull();
    expect(
      priorityToWin(
        { set_note: { pending: 1, blocked: {}, outranking: [], outrankingMaxPriority: null } },
        0
      )
    ).toBeNull();
  });
});
