import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { monitorAdjustments, transactions } from "@/lib/db/schema";
import { updateMonitorAdjustmentSchema } from "@/lib/api/schemas";
import { failureBody, parseJsonBody } from "@/lib/api/validation";
import { END_BEFORE_START } from "@/lib/monitors/adjustments";
import { UUID_RE } from "@/lib/monitors/validate";

// Next 16: dynamic segment params arrive as a Promise on the context arg.
type Context = { params: Promise<{ id: string; adjustmentId: string }> };

/** The adjustment, scoped to its monitor: another monitor's id is a 404. */
function matchAdjustment(id: string, adjustmentId: string) {
  return and(
    eq(monitorAdjustments.id, adjustmentId),
    eq(monitorAdjustments.monitorId, id)
  );
}

/** PATCH /api/monitors/[id]/adjustments/[adjustmentId]: change the last day it
 *  applies, from `{ endDate }` (null = its transaction's month end). 400 when
 *  that is before the transaction's date. */
export async function PATCH(request: NextRequest, { params }: Context) {
  try {
    const { id, adjustmentId } = await params;
    if (!UUID_RE.test(id) || !UUID_RE.test(adjustmentId)) {
      return NextResponse.json({ error: "Invalid id" }, { status: 400 });
    }
    const parsed = await parseJsonBody(request, updateMonitorAdjustmentSchema);
    if (!parsed.ok) return parsed.response;
    const { endDate } = parsed.data;

    const [current] = await db
      .select({ transactionDate: transactions.transactionDate })
      .from(monitorAdjustments)
      .innerJoin(transactions, eq(monitorAdjustments.transactionId, transactions.id))
      .where(matchAdjustment(id, adjustmentId));
    if (!current) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    if (endDate != null && endDate < current.transactionDate) {
      return NextResponse.json(failureBody(END_BEFORE_START), { status: 400 });
    }

    const [updated] = await db
      .update(monitorAdjustments)
      .set({ endDate, updatedAt: new Date() })
      .where(matchAdjustment(id, adjustmentId))
      .returning();
    if (!updated) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    return NextResponse.json(updated);
  } catch (error) {
    console.error(
      "PATCH /api/monitors/[id]/adjustments/[adjustmentId] failed:",
      error
    );
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

/** DELETE /api/monitors/[id]/adjustments/[adjustmentId]: unlink the
 *  transaction (the transaction itself stays). */
export async function DELETE(request: NextRequest, { params }: Context) {
  try {
    const { id, adjustmentId } = await params;
    if (!UUID_RE.test(id) || !UUID_RE.test(adjustmentId)) {
      return NextResponse.json({ error: "Invalid id" }, { status: 400 });
    }

    const deleted = await db
      .delete(monitorAdjustments)
      .where(matchAdjustment(id, adjustmentId))
      .returning({ id: monitorAdjustments.id });
    if (deleted.length === 0) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error(
      "DELETE /api/monitors/[id]/adjustments/[adjustmentId] failed:",
      error
    );
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
