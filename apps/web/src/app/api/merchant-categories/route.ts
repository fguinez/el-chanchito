import { NextResponse } from "next/server";
import { asc } from "drizzle-orm";
import { db } from "@/lib/db";
import { merchantCategoryCodes, merchantCategoryGroups } from "@/lib/db/schema";
import type { MerchantCategoryCatalog } from "@/lib/merchant-category";

/** GET /api/merchant-categories: the standard rubro taxonomy, read-only.
 *  `{ groups, codes }`: the rubro groups (V058) ordered by sortOrder, and the
 *  labelled ISO 18245 merchant category codes (V055, V056) with their group,
 *  ordered by code. Reference data for pickers and legends (the automation
 *  builder's "Rubro del comercio" condition); a transaction may carry a code
 *  not listed here, which merchant_category_group() puts in a range group. */
export async function GET() {
  try {
    const [groups, codes] = await Promise.all([
      db
        .select({
          slug: merchantCategoryGroups.slug,
          name: merchantCategoryGroups.name,
          color: merchantCategoryGroups.color,
          icon: merchantCategoryGroups.icon,
          sortOrder: merchantCategoryGroups.sortOrder,
        })
        .from(merchantCategoryGroups)
        .orderBy(asc(merchantCategoryGroups.sortOrder)),
      db
        .select({
          code: merchantCategoryCodes.code,
          label: merchantCategoryCodes.label,
          groupSlug: merchantCategoryCodes.groupSlug,
        })
        .from(merchantCategoryCodes)
        .orderBy(asc(merchantCategoryCodes.code)),
    ]);
    const body: MerchantCategoryCatalog = { groups, codes };
    return NextResponse.json(body);
  } catch (error) {
    console.error("GET /api/merchant-categories failed:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
