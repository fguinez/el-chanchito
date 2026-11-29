import { NextResponse } from "next/server";
import { withJsonBody } from "@/lib/api/validation";
import { createAutomationSchema } from "@/lib/automations/schema";
import { createAutomation, listAutomations } from "@/lib/automations/db";

/** GET /api/automations: every automation in the order it wins fields
 *  (priority desc, oldest first, then id). */
export async function GET() {
  try {
    return NextResponse.json(await listAutomations());
  } catch (error) {
    console.error("GET /api/automations failed:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

/**
 * POST /api/automations: create `{ name, conditions, actions, matchMode?,
 * priority?, enabled?, preset?, applyToExisting? }`. With `applyToExisting`
 * (default true) the rows it matches take its actions now (empty fields
 * only). 201 `{ automation, changed }`; 400 `{ error, field, issues }`.
 */
export const POST = withJsonBody(createAutomationSchema, async (body) => {
  try {
    const { automation, changed } = await createAutomation(body);
    return NextResponse.json({ automation, changed }, { status: 201 });
  } catch (error) {
    console.error("POST /api/automations failed:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
});
