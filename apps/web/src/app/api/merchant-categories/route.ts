import { NextResponse } from "next/server";
import { asc } from "drizzle-orm";
import { db } from "@/lib/db";
import { merchantCategoryCodes } from "@/lib/db/schema";
import type { MerchantCategory } from "@/lib/merchant-category";

/** GET /api/merchant-categories: the labelled ISO 18245 merchant category
 *  codes (V055, V056), `[{ code, label }]` ordered by code. Reference data for the
 *  automation builder's "Rubro del comercio" condition; a transaction may
 *  carry a code not listed here. */
export async function GET() {
  try {
    const rows: MerchantCategory[] = await db
      .select({ code: merchantCategoryCodes.code, label: merchantCategoryCodes.label })
      .from(merchantCategoryCodes)
      .orderBy(asc(merchantCategoryCodes.code));
    return NextResponse.json(rows);
  } catch (error) {
    console.error("GET /api/merchant-categories failed:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
