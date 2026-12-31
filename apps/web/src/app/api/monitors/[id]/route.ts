import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { monitors } from "@/lib/db/schema";
import { getRateBook } from "@/lib/rate-book";
import { evaluateMonitor } from "@/lib/monitors/evaluate";
import { replayHistory } from "@/lib/monitors/history";
import {
  loadMonitorAdjustments,
  loadProductCatalog,
  loadSnapshotsForProducts,
} from "@/lib/monitors/catalog";
import { buildAdjustmentTotals, withEffects } from "@/lib/monitors/effects";
import { UUID_RE, validateMonitorInput } from "@/lib/monitors/validate";
import {
  buildReferences,
  enrichMonitor,
  referencedProductIds,
  resolveHistoryRange,
} from "@/lib/monitors/serialize";
import { readJsonBody } from "@/lib/api/validation";

// Next 16: dynamic segment params arrive as a Promise on the context arg.
type Context = { params: Promise<{ id: string }> };

/**
 * GET /api/monitors/[id]: one monitor with evaluation, snapshot-replayed
 * `history`, a `references` row per distinct product/field the expressions
 * mention, and every `adjustments` row (variaciones, oldest transaction day
 * first, with their current effect and `adjustmentTotals` as GET
 * .../adjustments shapes them), which the evaluation and history thresholds
 * already include. The history window comes from `?days=N` (default 90, clamped
 * to [1, 365]) or an explicit `?from`/`?to` day range (inclusive, max 365 days,
 * `to` defaults to today).
 */
export async function GET(request: NextRequest, { params }: Context) {
  try {
    const { id } = await params;
    if (!UUID_RE.test(id)) {
      return NextResponse.json({ error: "Invalid id" }, { status: 400 });
    }

    const now = new Date();
    const { searchParams } = request.nextUrl;
    const range = resolveHistoryRange(
      {
        days: searchParams.get("days"),
        from: searchParams.get("from"),
        to: searchParams.get("to"),
      },
      now
    );
    if (!range.ok) {
      return NextResponse.json(
        { error: range.error, field: range.field },
        { status: 400 }
      );
    }

    const [row] = await db.select().from(monitors).where(eq(monitors.id, id));
    if (!row) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const [catalog, rates, adjustments] = await Promise.all([
      loadProductCatalog(),
      getRateBook(),
      loadMonitorAdjustments(id),
    ]);
    const def = { ...row, adjustments };
    const ctx = {
      date: now,
      products: catalog.byId,
      rates,
      currency: row.currency,
    };
    const evaluation = evaluateMonitor(def, ctx);
    const snapshots = await loadSnapshotsForProducts(referencedProductIds(row));
    const history = replayHistory(def, {
      snapshots,
      products: catalog.byId,
      rates,
      from: range.from,
      to: range.to,
    });
    const references = buildReferences(row, ctx);

    return NextResponse.json({
      ...enrichMonitor(row, catalog, evaluation),
      adjustments: withEffects(adjustments, row, ctx),
      adjustmentTotals: buildAdjustmentTotals(adjustments, row, ctx),
      history,
      references,
    });
  } catch (error) {
    console.error("GET /api/monitors/[id] failed:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

/** PUT /api/monitors/[id]: partial update; a body that includes thresholds
 *  must still carry an `alert` one. Bumps updatedAt. */
export async function PUT(request: NextRequest, { params }: Context) {
  try {
    const { id } = await params;
    if (!UUID_RE.test(id)) {
      return NextResponse.json({ error: "Invalid id" }, { status: 400 });
    }

    const read = await readJsonBody(request);
    if (!read.ok) return read.response;
    const body = read.body;

    const catalog = await loadProductCatalog();
    const result = validateMonitorInput(body, catalog, { partial: true });
    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, field: result.field, position: result.position },
        { status: result.status }
      );
    }

    const [updated] = await db
      .update(monitors)
      .set({ ...result.value, updatedAt: new Date() })
      .where(eq(monitors.id, id))
      .returning();
    if (!updated) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const [rates, adjustments] = await Promise.all([
      getRateBook(),
      loadMonitorAdjustments(id),
    ]);
    const evaluation = evaluateMonitor(
      { ...updated, adjustments },
      {
        date: new Date(),
        products: catalog.byId,
        rates,
        currency: updated.currency,
      }
    );
    return NextResponse.json(enrichMonitor(updated, catalog, evaluation));
  } catch (error) {
    console.error("PUT /api/monitors/[id] failed:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

/** DELETE /api/monitors/[id]: hard delete (its variaciones cascade). */
export async function DELETE(request: NextRequest, { params }: Context) {
  try {
    const { id } = await params;
    if (!UUID_RE.test(id)) {
      return NextResponse.json({ error: "Invalid id" }, { status: 400 });
    }

    const deleted = await db
      .delete(monitors)
      .where(eq(monitors.id, id))
      .returning({ id: monitors.id });
    if (deleted.length === 0) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("DELETE /api/monitors/[id] failed:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
