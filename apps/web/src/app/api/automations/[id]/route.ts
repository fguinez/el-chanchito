import { NextResponse, type NextRequest } from "next/server";
import { rowId } from "@/lib/api/schemas";
import { failureBody, parseJsonBody, parseSearchParams } from "@/lib/api/validation";
import {
  deleteAutomationQuerySchema,
  updateAutomationSchema,
} from "@/lib/automations/schema";
import { deleteAutomation, updateAutomation } from "@/lib/automations/db";

// Next 16: dynamic segment params arrive as a Promise on the context arg.
type Context = { params: Promise<{ id: string }> };

function invalidId() {
  return NextResponse.json(failureBody({ error: "Invalid automation id", field: "id" }), {
    status: 400,
  });
}

/**
 * PATCH /api/automations/[id]: any of `{ name, enabled, priority, matchMode,
 * conditions, actions, preset }` plus `recompute` (default true), which
 * recomputes the rows the automation owned or matched before the change and
 * those it matches after. 200 `{ automation, changed }`; 404 when unknown;
 * 400 for a category, product or rubro group that does not exist.
 */
export async function PATCH(request: NextRequest, { params }: Context) {
  const { id: rawId } = await params;
  if (!rowId.safeParse(rawId).success) return invalidId();
  const parsed = await parseJsonBody(request, updateAutomationSchema);
  if (!parsed.ok) return parsed.response;
  try {
    const outcome = await updateAutomation(rawId.toLowerCase(), parsed.data);
    if (!outcome) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (!outcome.ok) return NextResponse.json(failureBody(outcome), { status: 400 });
    const { automation, changed } = outcome;
    return NextResponse.json({ automation, changed });
  } catch (error) {
    console.error("PATCH /api/automations/[id] failed:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

/**
 * DELETE /api/automations/[id]?recompute=true|false (default true). With
 * recompute, the rows it owned are reset and re-applied by the other
 * automations; without, they keep its values. 200 `{ id, changed }`; 404 when
 * unknown.
 */
export async function DELETE(request: NextRequest, { params }: Context) {
  const { id: rawId } = await params;
  if (!rowId.safeParse(rawId).success) return invalidId();
  const query = parseSearchParams(request.nextUrl.searchParams, deleteAutomationQuerySchema);
  if (!query.ok) return query.response;
  try {
    const outcome = await deleteAutomation(rawId.toLowerCase(), query.data.recompute);
    if (!outcome) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json(outcome);
  } catch (error) {
    console.error("DELETE /api/automations/[id] failed:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
