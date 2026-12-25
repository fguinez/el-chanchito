import { NextResponse } from "next/server";
import { listRecurringCharges } from "@/lib/recurring-charges-db";

/** GET /api/recurring-charges: the subscriptions and bills detected in the
 *  movements, dearest first, with the charges behind each one and the
 *  Presupuesto item it matches. Read-only: nothing is stored. */
export async function GET() {
  return NextResponse.json(await listRecurringCharges(new Date()));
}
