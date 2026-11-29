import { describe, expect, it } from "vitest";
import {
  DEFAULT_CENTER,
  DEFAULT_ZOOM,
  PIN_ZOOM,
  cityCountryFromAddressParts,
  initialMapView,
  isSearchableQuery,
  isValidLatLng,
  wrapLongitude,
  parsePhotonResponse,
  parsePhotonReverse,
  photonFeatureToSuggestion,
  photonReverseUrl,
  photonSearchUrl,
  pinZoom,
  roundLatLng,
} from "@/lib/location-search";

// Synthetic places only ("Tienda de Ejemplo", "Ciudad Ficticia", "País
// Ficticio"); coordinates are round public values near Santiago's centre.

function feature(
  properties: Record<string, unknown>,
  coordinates: unknown = [-70.66, -33.45]
) {
  return { type: "Feature", geometry: { type: "Point", coordinates }, properties };
}

describe("initialMapView", () => {
  it("opens on the stored pin at street level", () => {
    const pin = { latitude: -33.4, longitude: -70.6 };
    expect(initialMapView(pin)).toEqual({ center: pin, zoom: PIN_ZOOM });
  });

  it("falls back to the default centre at city level", () => {
    expect(initialMapView(null)).toEqual({
      center: DEFAULT_CENTER,
      zoom: DEFAULT_ZOOM,
    });
    expect(DEFAULT_CENTER).toEqual({ latitude: -33.45, longitude: -70.66 });
  });

  it("ignores an out-of-range pin", () => {
    expect(initialMapView({ latitude: 95, longitude: 0 }).zoom).toBe(DEFAULT_ZOOM);
  });

  it("zooms out so a radius circle fits", () => {
    const pin = { latitude: -33, longitude: -70 };
    expect(initialMapView(pin, 5000).zoom).toBe(pinZoom(-33, 5000));
    expect(pinZoom(-33, null)).toBe(PIN_ZOOM);
    expect(pinZoom(-33, 50)).toBe(PIN_ZOOM);
    // At 33° S zoom 11 is ~64 m per pixel: a 10 km circle spans ~156 px.
    expect(pinZoom(-33, 5000)).toBe(11);
    expect(pinZoom(-33, 500)).toBe(14);
    expect(pinZoom(-33, 50000)).toBeLessThan(pinZoom(-33, 5000));
  });
});

describe("isValidLatLng / roundLatLng", () => {
  it.each([
    [{ latitude: 0, longitude: 0 }, true],
    [{ latitude: -90, longitude: 180 }, true],
    [{ latitude: 91, longitude: 0 }, false],
    [{ latitude: 0, longitude: -181 }, false],
    [{ latitude: Number.NaN, longitude: 0 }, false],
    [null, false],
  ])("%o is %s", (point, valid) => {
    expect(isValidLatLng(point)).toBe(valid);
  });

  it("wraps longitudes and clamps latitudes while rounding", () => {
    expect(roundLatLng({ latitude: -33.45, longitude: 289.34 })).toEqual({
      latitude: -33.45,
      longitude: -70.66,
    });
    expect(roundLatLng({ latitude: 91, longitude: -190 })).toEqual({
      latitude: 90,
      longitude: 170,
    });
  });

  it.each([
    [180, 180],
    [-180, -180],
    [190, -170],
    [-190, 170],
    [540, -180],
    [-70.66 - 720, -70.66],
  ])("wrapLongitude(%s) is %s", (input, expected) => {
    expect(wrapLongitude(input)).toBeCloseTo(expected, 9);
  });

  it("rounds to the stored 6 decimals", () => {
    expect(roundLatLng({ latitude: -33.1234567, longitude: -70.9876543 })).toEqual({
      latitude: -33.123457,
      longitude: -70.987654,
    });
  });
});

describe("isSearchableQuery", () => {
  it("needs at least 3 non-blank characters", () => {
    expect(isSearchableQuery("ab")).toBe(false);
    expect(isSearchableQuery("  ab  ")).toBe(false);
    expect(isSearchableQuery("abc")).toBe(true);
  });
});

describe("Photon URLs", () => {
  it("builds a biased search without lang", () => {
    const url = new URL(
      photonSearchUrl(" Tienda de Ejemplo ", { latitude: -33.45, longitude: -70.66 })
    );
    expect(url.origin + url.pathname).toBe("https://photon.komoot.io/api/");
    expect(url.searchParams.get("q")).toBe("Tienda de Ejemplo");
    expect(url.searchParams.get("limit")).toBe("6");
    expect(url.searchParams.get("lat")).toBe("-33.450000");
    expect(url.searchParams.get("lon")).toBe("-70.660000");
    expect(url.searchParams.has("lang")).toBe(false);
  });

  it("omits the bias without a point", () => {
    const url = new URL(photonSearchUrl("Tienda", null));
    expect(url.searchParams.has("lat")).toBe(false);
    expect(url.searchParams.has("lon")).toBe(false);
  });

  it("builds a reverse URL", () => {
    expect(photonReverseUrl({ latitude: -33.45, longitude: -70.66 })).toBe(
      "https://photon.komoot.io/reverse?lat=-33.450000&lon=-70.660000"
    );
  });
});

describe("photonFeatureToSuggestion", () => {
  it("maps a shop with its address", () => {
    const suggestion = photonFeatureToSuggestion(
      feature({
        name: "Tienda de Ejemplo",
        street: "Calle Ficticia",
        housenumber: "123",
        city: "Ciudad Ficticia",
        state: "Región Ficticia",
        country: "País Ficticio",
        osm_type: "N",
        osm_id: 1,
        type: "house",
      }),
      0
    );
    expect(suggestion).toEqual({
      id: "photon-N1-0",
      label: "Tienda de Ejemplo",
      secondary: "Calle Ficticia 123, Ciudad Ficticia, Región Ficticia, País Ficticio",
      pick: {
        name: "Tienda de Ejemplo",
        city: "Ciudad Ficticia",
        country: "País Ficticio",
        latitude: -33.45,
        longitude: -70.66,
      },
    });
  });

  it("uses the name as the city of a city feature", () => {
    const suggestion = photonFeatureToSuggestion(
      feature({ name: "Ciudad Ficticia", type: "city", country: "País Ficticio" }),
      2
    );
    expect(suggestion?.pick?.city).toBe("Ciudad Ficticia");
    // The label is not repeated on the second line.
    expect(suggestion?.secondary).toBe("País Ficticio");
    expect(suggestion?.id).toBe("photon-i2-2");
  });

  it("prefers the district (comuna) over a metro-wide city", () => {
    const suggestion = photonFeatureToSuggestion(
      feature({
        name: "Tienda",
        locality: "Barrio Ficticio",
        district: "Comuna Ficticia",
        city: "Ciudad Ficticia",
      }),
      0
    );
    expect(suggestion?.pick?.city).toBe("Comuna Ficticia");
    expect(suggestion?.secondary).toBe("Comuna Ficticia, Ciudad Ficticia");
  });

  it("never takes the locality (a neighbourhood) as the city", () => {
    expect(
      photonFeatureToSuggestion(
        feature({ name: "Tienda", locality: "Barrio Ficticio", city: "Ciudad Ficticia" }),
        0
      )?.pick?.city
    ).toBe("Ciudad Ficticia");
    expect(
      photonFeatureToSuggestion(feature({ name: "Tienda", county: "Comuna Ficticia" }), 0)
        ?.pick?.city
    ).toBe("Comuna Ficticia");
  });

  it("labels a nameless address by its street", () => {
    const suggestion = photonFeatureToSuggestion(
      feature({ street: "Calle Ficticia", housenumber: "123", city: "Ciudad Ficticia" }),
      0
    );
    expect(suggestion?.label).toBe("Calle Ficticia 123");
    expect(suggestion?.secondary).toBe("Ciudad Ficticia");
  });

  it("rounds coordinates and reads GeoJSON [lon, lat]", () => {
    const suggestion = photonFeatureToSuggestion(
      feature({ name: "Tienda" }, [-70.123456789, -33.987654321]),
      0
    );
    expect(suggestion?.pick).toMatchObject({ latitude: -33.987654, longitude: -70.123457 });
  });

  it.each([
    ["no coordinates", feature({ name: "Tienda" }, null)],
    ["out-of-range coordinates", feature({ name: "Tienda" }, [0, 120])],
    ["no name nor street", feature({ city: "Ciudad Ficticia" })],
  ])("skips a feature with %s", (_, f) => {
    expect(photonFeatureToSuggestion(f, 0)).toBeNull();
  });
});

describe("parsePhotonResponse", () => {
  it("keeps the usable features in order", () => {
    const body = {
      type: "FeatureCollection",
      features: [
        feature({ name: "Tienda de Ejemplo" }),
        feature({ city: "Ciudad Ficticia" }),
        null,
        feature({ name: "Otra Tienda de Ejemplo" }),
      ],
    };
    expect(parsePhotonResponse(body).map((s) => s.label)).toEqual([
      "Tienda de Ejemplo",
      "Otra Tienda de Ejemplo",
    ]);
  });

  it.each([null, "x", {}, { features: "x" }])("is empty for %o", (body) => {
    expect(parsePhotonResponse(body)).toEqual([]);
  });
});

describe("parsePhotonReverse", () => {
  it("picks the city in the same order as search results", () => {
    const props = { name: "Tienda", district: "Comuna Ficticia", city: "Ciudad Ficticia" };
    expect(parsePhotonReverse({ features: [feature(props)] })?.city).toBe(
      photonFeatureToSuggestion(feature(props), 0)?.pick?.city
    );
  });

  it("reads city and country from the first feature", () => {
    expect(
      parsePhotonReverse({
        features: [
          feature({ name: "Calle Ficticia", city: "Ciudad Ficticia", country: "País Ficticio" }),
          feature({ city: "Otra Ciudad" }),
        ],
      })
    ).toEqual({ city: "Ciudad Ficticia", country: "País Ficticio" });
  });

  it.each([null, {}, { features: [] }, { features: [feature({ name: "Mar" })] }])(
    "is null without city or country for %o",
    (body) => {
      expect(parsePhotonReverse(body)).toBeNull();
    }
  );
});

describe("cityCountryFromAddressParts", () => {
  const country = { longText: "País Ficticio", types: ["country", "political"] };

  it("prefers the locality", () => {
    expect(
      cityCountryFromAddressParts([
        { longText: "Calle Ficticia", types: ["route"] },
        { longText: "Ciudad Ficticia", types: ["locality", "political"] },
        { longText: "Comuna Ficticia", types: ["administrative_area_level_2"] },
        country,
      ])
    ).toEqual({ city: "Ciudad Ficticia", country: "País Ficticio" });
  });

  it("falls back to the second, then first, administrative level", () => {
    expect(
      cityCountryFromAddressParts([
        { longText: "Región Ficticia", types: ["administrative_area_level_1"] },
        { longText: "Comuna Ficticia", types: ["administrative_area_level_2"] },
        country,
      ]).city
    ).toBe("Comuna Ficticia");
    expect(
      cityCountryFromAddressParts([
        { longText: "Región Ficticia", types: ["administrative_area_level_1"] },
      ])
    ).toEqual({ city: "Región Ficticia", country: null });
  });

  it("skips blank values and is all-null without parts", () => {
    expect(
      cityCountryFromAddressParts([
        { longText: " ", types: ["locality"] },
        { longText: null, types: ["country"] },
      ])
    ).toEqual({ city: null, country: null });
    expect(cityCountryFromAddressParts([])).toEqual({ city: null, country: null });
  });
});
