import { NextRequest, NextResponse } from "next/server";
import { failureBody, parseSearchParams } from "@/lib/api/validation";
import { wealthChangesQuerySchema } from "@/lib/api/schemas";
import { getRateBook } from "@/lib/rate-book";
import { loadWealthProducts, loadWealthRows } from "@/lib/wealth-db";
import {
  buildWealthChanges,
  type WealthChangesRefusal,
} from "@/lib/wealth-changes";

function refusalMessage({ reason, supportedFrom }: WealthChangesRefusal): string {
  switch (reason) {
    case "no_history":
      return "No product balances have been recorded yet";
    case "legacy_totals":
      return `Must be ${supportedFrom} or later; earlier dates only have legacy totals, with no products behind them`;
    case "before_first_record":
      return `Must be ${supportedFrom} or later, the first day with product balances`;
  }
}

/**
 * GET /api/wealth/changes?from=&to=: what moved net worth between two dates,
 * one row per product, adding up to the difference between the same dates of
 * GET /api/wealth (see lib/wealth-changes). A date with no point of its own
 * reads the latest one before it; the response says which were compared.
 * 400 with `reason` and `supportedFrom` when `from` is too early.
 */
export async function GET(request: NextRequest) {
  const parsed = parseSearchParams(
    request.nextUrl.searchParams,
    wealthChangesQuerySchema
  );
  if (!parsed.ok) return parsed.response;

  const [book, { legacy, snapshots }, products] = await Promise.all([
    getRateBook(),
    loadWealthRows(),
    loadWealthProducts(),
  ]);
  const result = buildWealthChanges(
    legacy,
    snapshots,
    products,
    book,
    parsed.data
  );
  if (!result.ok) {
    return NextResponse.json(
      {
        ...failureBody({ error: refusalMessage(result.refusal), field: "from" }),
        ...result.refusal,
      },
      { status: 400 }
    );
  }
  return NextResponse.json(result.changes);
}
