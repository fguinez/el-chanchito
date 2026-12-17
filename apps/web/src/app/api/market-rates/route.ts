import { NextRequest, NextResponse } from "next/server";
import { marketRatesQuerySchema } from "@/lib/api/schemas";
import { failureBody, parseSearchParams } from "@/lib/api/validation";
import { getMarketFxSeries } from "@/lib/market-fx";

/** A currency pair's published daily market rates; `series` is null when no
 *  source covers the pair, 502 when a source fails. */
export async function GET(request: NextRequest) {
  const parsed = parseSearchParams(request.nextUrl.searchParams, marketRatesQuerySchema);
  if (!parsed.ok) return parsed.response;
  const { base, quote, from, to } = parsed.data;
  try {
    const series = await getMarketFxSeries(base, quote, from, to);
    return NextResponse.json({ series });
  } catch (error) {
    console.error("market rates fetch failed", { base, quote, error: String(error) });
    return NextResponse.json(failureBody({ error: "Market rate source unavailable" }), {
      status: 502,
    });
  }
}
