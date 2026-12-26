// Pure parsing behind the dashboard CSV import (components/dashboard/CsvImport):
// bank export text -> cell grid -> the rows POST /api/import receives.
// Deliberately simple: one row per line (no line breaks inside quotes) and
// Chilean number and date formats only.

import { normalizeSearchText } from "@/lib/transaction-search";

/** A transaction row ready for POST /api/import. */
export interface ParsedRow {
  description: string;
  amount: number;
  date: string;
}

/** Column index of each field in the data rows. */
export interface ColumnMapping {
  description: number;
  amount: number;
  date: number;
}

/** Positional mapping used when a header is not recognized. */
export const DEFAULT_MAPPING: Readonly<ColumnMapping> = {
  description: 0,
  amount: 1,
  date: 2,
};

// Lowercased, unaccented header names recognized per field; the leftmost
// matching header wins.
const HEADER_KEYWORDS: Record<keyof ColumnMapping, string[]> = {
  description: ["descripcion", "description", "detalle", "glosa", "concepto"],
  amount: ["monto", "amount", "valor", "cargo", "abono"],
  date: ["fecha", "date", "dia"],
};

/** A complete quoted cell at the current position: `""` inside is a literal
 *  quote, and only a separator or the end of the line may follow it. */
const QUOTED_CELL: Record<string, RegExp> = {
  ";": /"((?:[^"]|"")*)"(?=;|$)/y,
  ",": /"((?:[^"]|"")*)"(?=,|$)/y,
};

/** A cell read as plain text: trimmed, minus a quote at either end. */
const plainCell = (cell: string) => cell.replace(/^"|"$/g, "").trim();

/** Splits one line into trimmed cells. A cell whose quotes do not close is read
 *  as plain text up to the next separator, so an unclosed quote does not swallow
 *  the cells after it. A line quoted as a whole, with or without empty cells
 *  after it, is split at every separator. */
function splitLine(line: string, sep: string): string[] {
  const cells: string[] = [];
  let pos = 0;
  while (pos <= line.length) {
    const quoted = QUOTED_CELL[sep];
    quoted.lastIndex = pos;
    const match = quoted.exec(line);
    if (match) {
      cells.push(match[1].replaceAll('""', '"').trim());
      pos = quoted.lastIndex + 1;
      continue;
    }
    const next = line.indexOf(sep, pos);
    const end = next === -1 ? line.length : next;
    cells.push(plainCell(line.slice(pos, end)));
    pos = end + 1;
  }
  const quotedWhole = cells[0].includes(sep) && cells.slice(1).every((cell) => !cell);
  return quotedWhole ? line.split(sep).map(plainCell) : cells;
}

/**
 * Splits CSV text into trimmed, non-blank rows of cells, header included.
 * The separator is `;` when the first line contains one, else `,`; inside a
 * quoted cell it is plain text. Trimming the lines also drops a leading BOM,
 * which JavaScript counts as whitespace.
 */
export function splitCsvRows(text: string): string[][] {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l);
  if (lines.length === 0) return [];

  const sep = lines[0].includes(";") ? ";" : ",";
  return lines.map((line) => splitLine(line, sep));
}

/** Maps each field to the first header matching its keywords (ignoring
 *  case), else to the first that does without its accents, else falls back to
 *  DEFAULT_MAPPING. Exact spellings go first so that a file with both "Detalle"
 *  and "Descripción" keeps the column, and so the keys, it always had. */
export function detectColumns(headers: string[]): ColumnMapping {
  const spellings = [headers.map((c) => c.toLowerCase()), headers.map(normalizeSearchText)];
  const find = (field: keyof ColumnMapping) => {
    for (const h of spellings) {
      const idx = h.findIndex((c) => HEADER_KEYWORDS[field].includes(c));
      if (idx >= 0) return idx;
    }
    return DEFAULT_MAPPING[field];
  };
  return {
    description: find("description"),
    amount: find("amount"),
    date: find("date"),
  };
}

/**
 * Parses a Chilean-formatted amount (`.` thousands, `,` decimals, e.g.
 * `1.234` or `-1.234,56`) into a rounded integer; 0 when unreadable.
 */
export function parseAmount(raw: string): number {
  const amountStr = raw
    .replace(/\./g, "")
    .replace(",", ".")
    .replace(/[^0-9.\-]/g, "");
  return Math.round(parseFloat(amountStr) || 0);
}

/** Rewrites DD/MM/YYYY or DD-MM-YYYY as YYYY-MM-DD, and a leading
 *  YYYY/MM/DD or YYYY-MM-DD (dropping any trailing time) as YYYY-MM-DD;
 *  any other value is returned unchanged. */
export function parseDate(raw: string): string {
  const ddmmyyyy = raw.match(/(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (ddmmyyyy) {
    return `${ddmmyyyy[3]}-${ddmmyyyy[2].padStart(2, "0")}-${ddmmyyyy[1].padStart(2, "0")}`;
  }
  const yyyymmdd = raw.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/);
  if (yyyymmdd) {
    return `${yyyymmdd[1]}-${yyyymmdd[2].padStart(2, "0")}-${yyyymmdd[3].padStart(2, "0")}`;
  }
  return raw;
}

/** Reads each data row through the mapping, dropping rows with no
 *  description, no date or a zero amount. */
export function toParsedRows(
  rows: string[][],
  mapping: ColumnMapping
): ParsedRow[] {
  return rows
    .map((row) => ({
      description: row[mapping.description] || "",
      amount: parseAmount(row[mapping.amount] || "0"),
      date: parseDate(row[mapping.date] || ""),
    }))
    .filter((r) => r.description && r.amount !== 0 && r.date);
}

/** What POST /api/import answers. */
export interface ImportCounts {
  imported: number;
  duplicates: number;
  skipped: number;
  total: number;
}

/** The result line under the import button. */
export function importSummary(counts: ImportCounts): string {
  return [
    `Importados: ${counts.imported}`,
    `Duplicados: ${counts.duplicates}`,
    `Omitidos: ${counts.skipped}`,
    `Total: ${counts.total}`,
  ].join(", ");
}
