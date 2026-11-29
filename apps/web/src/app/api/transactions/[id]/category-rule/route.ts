import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/lib/db";
import { rowId, transactionCategoryRuleSchema } from "@/lib/api/schemas";
import { failureBody, parseJsonBody } from "@/lib/api/validation";
import { applyCategoryAutomationFromTransaction } from "@/lib/automations/db";
import { isDeadlock } from "@/lib/management";

// Next 16: dynamic segment params arrive as a Promise on the context arg.
type Context = { params: Promise<{ id: string }> };

/**
 * POST /api/transactions/[id]/category-rule: categorize this transaction and
 * every one with the same description, now and from now on, in one database
 * transaction, through a preset 'category' automation with an exact
 * description condition (see applyCategoryAutomationFromTransaction). Body
 * `{ categoryId, onlyIfUncategorized? }`; with `onlyIfUncategorized: true`
 * this row is only updated while it has no category and is not marked manual.
 *
 * 200 `{ automation, created, updatedCount, transactionUpdated }`
 * (`created`: false when an automation for that description was reused;
 * `updatedCount`: rows besides this one that took the category;
 * `transactionUpdated`: whether this one did); 400 `{ error, field, issues }`
 * on a malformed id or body, an unknown category or an empty or too long
 * description; 404 for an unknown or deleted transaction.
 */
export async function POST(request: NextRequest, { params }: Context) {
  const { id: rawId } = await params;
  if (!rowId.safeParse(rawId).success) {
    return NextResponse.json(
      failureBody({ error: "Invalid transaction id", field: "id" }),
      { status: 400 }
    );
  }
  const id = rawId.toLowerCase();

  const parsed = await parseJsonBody(request, transactionCategoryRuleSchema);
  if (!parsed.ok) return parsed.response;

  try {
    const run = () =>
      db.transaction((tx) =>
        applyCategoryAutomationFromTransaction(tx, id, parsed.data.categoryId.toLowerCase(), {
          onlyIfUncategorized: parsed.data.onlyIfUncategorized,
        })
      );
    // A concurrent full reapply locks rows in id order while this locks its
    // own row first; Postgres breaks such a deadlock by aborting one side,
    // and the whole transaction is safe to run again once.
    const outcome = await run().catch((error: unknown) => {
      if (isDeadlock(error)) return run();
      throw error;
    });
    if (!outcome.ok) {
      if (outcome.status === 404) {
        return NextResponse.json({ error: "Transaction not found" }, { status: 404 });
      }
      return NextResponse.json(failureBody(outcome), { status: 400 });
    }
    return NextResponse.json({
      automation: outcome.automation,
      created: outcome.created,
      updatedCount: outcome.updatedCount,
      transactionUpdated: outcome.transactionUpdated,
    });
  } catch (error) {
    console.error("POST /api/transactions/[id]/category-rule failed:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
