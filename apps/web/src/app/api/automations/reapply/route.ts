import { NextResponse } from "next/server";
import { withJsonBody } from "@/lib/api/validation";
import { reapplyAutomationsSchema } from "@/lib/automations/schema";
import { reapplyAutomations } from "@/lib/automations/db";

/**
 * POST /api/automations/reapply: `{ automationId? }`. Recomputes that
 * automation's scope (rows it owns or matches), or every non-deleted row
 * without an id: automation-owned fields are reset and re-applied, manual
 * ones never change. 200 `{ changed }`; 404 for an unknown automation.
 */
export const POST = withJsonBody(reapplyAutomationsSchema, async (body) => {
  try {
    const outcome = await reapplyAutomations(body.automationId);
    if (!outcome) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json(outcome);
  } catch (error) {
    console.error("POST /api/automations/reapply failed:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
});
