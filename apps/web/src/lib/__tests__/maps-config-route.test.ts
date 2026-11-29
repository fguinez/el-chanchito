import { afterEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/api/maps/config/route";
import { readMapsConfig } from "@/lib/maps-config";

// Obviously fake key; never use a real one in tests.
const FAKE_KEY = "fake-maps-key-for-tests";

describe("readMapsConfig", () => {
  it("is OpenStreetMap without a key", () => {
    expect(readMapsConfig({})).toEqual({ provider: "osm" });
    expect(readMapsConfig({ GOOGLE_MAPS_API_KEY: "  " })).toEqual({ provider: "osm" });
  });

  it("is Google with a key, the map id optional", () => {
    expect(readMapsConfig({ GOOGLE_MAPS_API_KEY: FAKE_KEY })).toEqual({
      provider: "google",
      apiKey: FAKE_KEY,
      mapId: null,
    });
    expect(
      readMapsConfig({ GOOGLE_MAPS_API_KEY: ` ${FAKE_KEY} `, GOOGLE_MAPS_MAP_ID: "fake-map-id" })
    ).toEqual({ provider: "google", apiKey: FAKE_KEY, mapId: "fake-map-id" });
  });
});

describe("GET /api/maps/config", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads the env at request time and is never cached", async () => {
    vi.stubEnv("GOOGLE_MAPS_API_KEY", "");
    const osm = await GET();
    expect(await osm.json()).toEqual({ provider: "osm" });
    expect(osm.headers.get("cache-control")).toBe("no-store");

    vi.stubEnv("GOOGLE_MAPS_API_KEY", FAKE_KEY);
    const google = await GET();
    expect(await google.json()).toEqual({ provider: "google", apiKey: FAKE_KEY, mapId: null });
    expect(google.headers.get("cache-control")).toBe("no-store");
  });
});
