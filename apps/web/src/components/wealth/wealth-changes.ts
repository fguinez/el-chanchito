// Wording and grouping of the "¿Qué movió mi patrimonio?" card, kept free of
// React so the claims it makes about money can be unit tested.

import type {
  WealthChangeRow,
  WealthChanges,
  WealthChangesRefusal,
} from "@/lib/wealth-changes";
import { formatCLP, formatPlainDateEs, formatSignedCLP } from "@/lib/utils";

/** The response as JSON; every date in it is already a plain string. */
export type WealthChangesResponse = WealthChanges;

export type PeriodPreset = { label: string; from: string };

/** `day` minus whole months, on the last day of a shorter month. */
export function monthsBefore(day: string, months: number): string {
  const [year, month, date] = day.split("-").map(Number);
  const lastDay = new Date(Date.UTC(year, month - months, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1 - months, Math.min(date, lastDay)))
    .toISOString()
    .slice(0, 10);
}

/** The quick periods that fit in the recorded days, ending on the last one:
 *  a period reaching further back would show fewer days than its name says. */
export function periodPresets(first: string, last: string): PeriodPreset[] {
  return [
    { label: "1 mes", from: monthsBefore(last, 1) },
    { label: "3 meses", from: monthsBefore(last, 3) },
    { label: "6 meses", from: monthsBefore(last, 6) },
    { label: "1 año", from: monthsBefore(last, 12) },
  ]
    .filter((preset) => preset.from > first)
    .concat({ label: "Todo", from: first });
}

export type WealthChangeGroups = {
  raised: WealthChangeRow[];
  lowered: WealthChangeRow[];
  /** Their amount comes from what was recorded, so it is no gain or loss. */
  recorded: WealthChangeRow[];
  /** No effect, but with something to explain. */
  flagged: WealthChangeRow[];
  unchanged: WealthChangeRow[];
};

/** A product with no effect that still needs a word: its balance stopped
 *  being read, nothing converts it, its debt is unknown, or a deposit and a
 *  loss cancelled out. One closed at 0 before the period has nothing to say. */
function needsExplaining(row: WealthChangeRow, from: string): boolean {
  if (!row.convertible || !row.reported || row.split) return true;
  if (row.lastCheckedOn === null) return false;
  return row.to !== 0 || (row.inactive && row.lastCheckedOn > from);
}

/** Every row in exactly one group, each keeping the ranking. */
export function groupChanges(
  rows: WealthChangeRow[],
  from: string
): WealthChangeGroups {
  const groups: WealthChangeGroups = {
    raised: [],
    lowered: [],
    recorded: [],
    flagged: [],
    unchanged: [],
  };
  for (const row of rows) {
    if (row.change === 0) {
      (needsExplaining(row, from) ? groups.flagged : groups.unchanged).push(row);
    } else if (row.status !== "changed") groups.recorded.push(row);
    else if (row.change > 0) groups.raised.push(row);
    else groups.lowered.push(row);
  }
  return groups;
}

export function sumChanges(rows: WealthChangeRow[]): number {
  return rows.reduce((sum, row) => sum + row.change, 0);
}

/** What happened to a product, one sentence per line. Never calls a rise a
 *  return unless the institution's own figures say so (`split`). */
export function describeChange(row: WealthChangeRow): string[] {
  const lines: string[] = [];
  const from = formatCLP(row.from ?? 0);
  const to = formatCLP(row.to ?? 0);
  const debt = row.role === "liability";
  const atToday =
    row.currency === "CLP"
      ? ""
      : row.kind === "crypto"
        ? ", al precio de hoy"
        : ", al tipo de cambio de hoy";
  // From the first balance recorded to the last one of the period.
  const sinceStart =
    row.startedWith === null || row.startedWith === row.to
      ? `${debt ? "Deuda" : "Valor"}: ${to}${atToday}.`
      : `Desde entonces ${debt ? "la deuda " : ""}pasó de ` +
        `${formatCLP(row.startedWith)} a ${to}${atToday}.`;
  const startDay = row.startedOn
    ? ` el ${formatPlainDateEs(row.startedOn)}`
    : "";

  if (row.status === "started") {
    lines.push(`Empezó a registrarse${startDay}.`);
  }
  if (!row.convertible) {
    lines.push(`Sin tipo de cambio para ${row.currency}: cuenta como $0.`);
  } else if (row.status === "debt_unreported") {
    lines.push(
      `La deuda dejó de informarse y cuenta como $0. Antes: ${from}${atToday}.`
    );
  } else if (!row.reported) {
    lines.push("La institución no informa la deuda: cuenta como $0.");
  } else {
    switch (row.status) {
      case "started":
        lines.push(sinceStart);
        break;
      case "debt_reported":
        lines.push(
          `La deuda empezó a informarse${startDay}; antes contaba como $0.`,
          sinceStart
        );
        break;
      case "changed":
        lines.push(`${debt ? "Deuda: de" : "De"} ${from} a ${to}${atToday}.`);
        break;
      case "unchanged":
        lines.push(`${debt ? "Deuda" : "Valor"}: ${to}${atToday}.`);
    }
  }

  if (row.split) {
    lines.push(
      `Aportes netos ${formatSignedCLP(row.split.contributions)}, ` +
        `rentabilidad ${formatSignedCLP(row.split.returns)}.`
    );
  } else if (
    row.status === "changed" &&
    (row.kind === "investment" || row.kind === "stock")
  ) {
    lines.push("Los datos no permiten separar aportes de rentabilidad.");
  }

  if (row.lastCheckedOn !== null) {
    const day = formatPlainDateEs(row.lastCheckedOn);
    if (!row.inactive) {
      lines.push(`Sin datos nuevos desde el ${day}: se repite el último saldo.`);
    } else if (!row.convertible || !row.reported) {
      lines.push(`Inactivo. Último dato: ${day}.`);
    } else if (row.to === 0) {
      lines.push(`Cerrado. Último dato: ${day}.`);
    } else {
      lines.push(`Inactivo: sigue contando con su último saldo, del ${day}.`);
    }
  }
  return lines;
}

/** Why a start date was refused, and the first one that works. */
export function refusalText({
  reason,
  supportedFrom,
}: WealthChangesRefusal): string {
  const first = supportedFrom ? formatPlainDateEs(supportedFrom) : "";
  switch (reason) {
    case "no_history":
      return "Todavía no hay saldos registrados por producto.";
    case "legacy_totals":
      return `Elige una fecha desde el ${first}. Antes de ese día solo hay totales ingresados a mano, sin el detalle por producto.`;
    case "before_first_record":
      return `Elige una fecha desde el ${first}, el primer día con saldos registrados.`;
  }
}
