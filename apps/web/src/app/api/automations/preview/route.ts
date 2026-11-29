import { NextResponse } from "next/server";
import { withJsonBody } from "@/lib/api/validation";
import { previewAutomationSchema } from "@/lib/automations/schema";
import { previewAutomation } from "@/lib/automations/db";

/**
 * POST /api/automations/preview: `{ definition: { matchMode?, conditions,
 * actions, priority? }, selfId?, search?, limit? }` -> `{ matchCount,
 * wouldChangeCount, sample }`, evaluated over the non-deleted rows by the same
 * SQL functions the trigger and recompute use (see previewAutomation). A POST
 * because the definition is a JSON document; nothing is written.
 */
export const POST = withJsonBody(previewAutomationSchema, async (body) => {
  try {
    return NextResponse.json(
      await previewAutomation({
        definition: body.definition,
        selfId: body.selfId,
        search: body.search,
        limit: body.limit,
      })
    );
  } catch (error) {
    console.error("POST /api/automations/preview failed:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
});
