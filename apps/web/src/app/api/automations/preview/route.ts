import { NextResponse } from "next/server";
import { withJsonBody } from "@/lib/api/validation";
import { previewAutomationSchema } from "@/lib/automations/schema";
import { previewAutomation } from "@/lib/automations/db";
import { isQueryCanceled } from "@/lib/management";

/** The 503 a preview that ran past its statement timeout gets. */
export const PREVIEW_TIMEOUT_MESSAGE =
  "La vista previa tardó demasiado; agrega condiciones más específicas";

/**
 * POST /api/automations/preview: `{ definition: { matchMode?, conditions,
 * actions, priority? }, selfId?, search?, limit? }` -> `{ matchCount,
 * wouldChangeCount, actionSummary, sample }` (per action: rows it would
 * change and why the others would not; per sample row: each action's
 * outcome), evaluated over the non-deleted rows by the same
 * SQL functions the trigger and recompute use (see previewAutomation). A POST
 * because the definition is a JSON document; nothing is written. A preview
 * that runs past its statement timeout answers 503 with a Spanish `error`.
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
    if (isQueryCanceled(error)) {
      return NextResponse.json({ error: PREVIEW_TIMEOUT_MESSAGE }, { status: 503 });
    }
    console.error("POST /api/automations/preview failed:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
});
