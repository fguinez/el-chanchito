import { NextResponse } from "next/server";

import { readMapsConfig } from "@/lib/maps-config";

const NO_STORE = { "cache-control": "no-store" } as const;

/**
 * GET /api/maps/config: which map provider the location picker uses. The
 * Google key is browser-exposed by design (the Maps JavaScript API runs in the
 * page); USAGE.md says to restrict it by HTTP referrer and API.
 */
export async function GET() {
  return NextResponse.json(readMapsConfig(), { headers: NO_STORE });
}
