import { afterEach, describe, expect, it, vi } from "vitest";
import { getMarketFxSeries } from "../market-fx";

// Synthetic rates only.
function respond(status: number, body: unknown) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status }));
}

afterEach(() => vi.unstubAllGlobals());

describe("getMarketFxSeries", () => {
  it("reads ECB rates for a pair without CLP", async () => {
    const fetchMock = respond(200, {
      rates: { "2026-01-02": { MXN: 20 }, "2026-01-01": { MXN: 19 } },
    });
    vi.stubGlobal("fetch", fetchMock);

    const series = await getMarketFxSeries("USD", "MXN", "2026-01-01", "2026-01-02");

    expect(series?.source).toBe("Banco Central Europeo");
    expect(series?.points).toEqual([
      { date: "2026-01-01", rate: 19 },
      { date: "2026-01-02", rate: 20 },
    ]);
  });

  it("reads the observed dollar for USD in CLP, inverted when CLP is the base", async () => {
    vi.stubGlobal(
      "fetch",
      respond(200, {
        serie: [
          { fecha: "2026-01-02T03:00:00.000Z", valor: 1000 },
          { fecha: "2025-12-31T03:00:00.000Z", valor: 999 },
        ],
      })
    );

    const series = await getMarketFxSeries("CLP", "USD", "2026-01-01", "2026-01-05");

    expect(series?.source).toBe("Banco Central de Chile");
    expect(series?.points).toEqual([{ date: "2026-01-02", rate: 0.001 }]);
  });

  it("is null for a pair no source covers", async () => {
    vi.stubGlobal("fetch", respond(404, {}));

    expect(await getMarketFxSeries("USD", "XAF", "2026-01-01", "2026-01-02")).toBeNull();
    expect(await getMarketFxSeries("BRL", "CLP", "2026-01-01", "2026-01-02")).toBeNull();
  });

  it("throws when a source fails", async () => {
    vi.stubGlobal("fetch", respond(500, {}));

    await expect(getMarketFxSeries("USD", "JPY", "2026-01-01", "2026-01-02")).rejects.toThrow();
  });
});
