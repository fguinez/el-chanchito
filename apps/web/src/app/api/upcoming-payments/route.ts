import { NextResponse } from "next/server";
import { loadUpcomingPayments } from "@/lib/upcoming-payments-db";

/** GET /api/upcoming-payments: the active credit cards' statements to pay,
 *  earliest due date first (see lib/upcoming-payments). Read only. */
export async function GET() {
  return NextResponse.json(await loadUpcomingPayments(new Date()));
}
