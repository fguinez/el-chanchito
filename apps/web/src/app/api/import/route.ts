import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { transactions } from "@/lib/db/schema";
import { resolveProductId } from "@/lib/db/resolve";
import { withJsonBody } from "@/lib/api/validation";
import { csvKeyer } from "@/lib/csv-import-key";
import { csvRowSchema, importSchema, monthStart } from "@/lib/api/schemas";

/**
 * POST /api/import: import transactions from parsed CSV data.
 *
 * A malformed body or an unknown `kind` is a 400; a row without a
 * description, a finite amount or a YYYY-MM-DD date is skipped. A row whose
 * key is already stored (soft-deleted ones included) counts as a duplicate.
 */
export const POST = withJsonBody(importSchema, async (body) => {
  const { rows } = body;
  const kind = body.kind ?? body.accountType ?? "checking";

  const productId = await resolveProductId(body.institution || "csv_import", kind);

  const externalIdOf = csvKeyer();
  let imported = 0;
  let duplicates = 0;
  let skipped = 0;

  for (const raw of rows) {
    const parsed = csvRowSchema.safeParse(raw);
    if (!parsed.success) {
      skipped++;
      continue;
    }
    const row = parsed.data;

    const externalId = externalIdOf(row);

    try {
      const inserted = await db
        .insert(transactions)
        .values({
          productId,
          description: row.description,
          amount: row.amount,
          transactionDate: row.date,
          scheduledMonth: monthStart(row.date),
          source: "csv_import",
          externalId,
        })
        .onConflictDoNothing()
        .returning({ id: transactions.id });

      if (inserted.length > 0) imported++;
      else duplicates++;
    } catch {
      skipped++;
    }
  }

  return NextResponse.json({ imported, duplicates, skipped, total: rows.length });
});
