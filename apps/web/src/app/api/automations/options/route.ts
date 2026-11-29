import { NextResponse } from "next/server";
import { automationOptions } from "@/lib/automations/db";

/**
 * GET /api/automations/options: what the condition builder offers, `{
 * products: [{ id, name, kind, currency, isActive, institutionSlug,
 * institutionName }], institutions: [{ slug, name }], currencies, locations:
 * { countries, cities } }`. Categories come from GET /api/categories.
 */
export async function GET() {
  try {
    return NextResponse.json(await automationOptions());
  } catch (error) {
    console.error("GET /api/automations/options failed:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
