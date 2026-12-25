import { createHash } from "node:crypto";
import type { ParsedRow } from "@/lib/csv-parse";

/**
 * Returns a function that gives each row of one import its `external_id`:
 * `csv_{sha256(date|description|amount)}_{n}`, where n counts the identical
 * rows before it in the same file. Twins therefore get distinct keys, and
 * importing the file again produces the same ones. V061 re-keyed the older
 * rows with the same formula in SQL: change both or neither.
 */
export function csvKeyer(): (row: ParsedRow) => string {
  const seen = new Map<string, number>();
  return ({ date, description, amount }) => {
    const hash = createHash("sha256")
      .update(`${date}|${description}|${amount}`)
      .digest("hex");
    const occurrence = seen.get(hash) ?? 0;
    seen.set(hash, occurrence + 1);
    return `csv_${hash}_${occurrence}`;
  };
}
