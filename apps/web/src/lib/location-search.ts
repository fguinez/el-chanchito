// Pure location picker helpers: default map view, Photon mapping, Google address parts.

/** A point on the map, in the same names the stored location uses. */
export interface LatLng {
  latitude: number;
  longitude: number;
}

/**
 * What a pick changes in the form. Every key is optional: a pin drag sends
 * only coordinates, its reverse geocoding later only city/country.
 */
export interface LocationPick {
  name?: string | null;
  city?: string | null;
  country?: string | null;
  latitude?: number;
  longitude?: number;
}

/** One row of the search dropdown. */
export interface PlaceSuggestion {
  /** Stable within one result list (React key, aria ids). */
  id: string;
  /** First line: the place itself. */
  label: string;
  /** Second line: street, city, region, country; null when nothing to add. */
  secondary: string | null;
  /**
   * The location the suggestion resolves to when it already carries one
   * (Photon); null when it must be fetched on select (Google Places).
   */
  pick: (LocationPick & LatLng) | null;
}

/** Santiago's centre, a public round value: where the map opens with no pin. */
export const DEFAULT_CENTER: LatLng = { latitude: -33.45, longitude: -70.66 };
/** City-level zoom for the default view. */
export const DEFAULT_ZOOM = 11;
/** Street-level zoom once there is a pin. */
export const PIN_ZOOM = 16;

/** Searches start at this many characters. */
export const MIN_QUERY_LENGTH = 3;
export const SEARCH_DEBOUNCE_MS = 300;
export const SEARCH_RESULT_LIMIT = 6;

const COORDINATE_DECIMALS = 6;
const PHOTON_BASE_URL = "https://photon.komoot.io";

/** Rounded to the stored NUMERIC(9, 6) precision. */
export function roundCoordinate(value: number): number {
  return Number(value.toFixed(COORDINATE_DECIMALS));
}

/** Longitude wrapped into [-180, 180] (a panned map can report 190 for -170). */
export function wrapLongitude(longitude: number): number {
  if (longitude >= -180 && longitude <= 180) return longitude;
  return ((((longitude + 180) % 360) + 360) % 360) - 180;
}

/** A point rounded to the stored precision, latitude clamped and longitude wrapped. */
export function roundLatLng(point: LatLng): LatLng {
  return {
    latitude: roundCoordinate(Math.min(90, Math.max(-90, point.latitude))),
    longitude: roundCoordinate(wrapLongitude(point.longitude)),
  };
}

/** True for a finite, in-range latitude/longitude pair. */
export function isValidLatLng(point: Partial<LatLng> | null | undefined): point is LatLng {
  if (!point) return false;
  const { latitude, longitude } = point;
  return (
    typeof latitude === "number" &&
    typeof longitude === "number" &&
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    Math.abs(latitude) <= 90 &&
    Math.abs(longitude) <= 180
  );
}

/** Diameter, in map pixels, a radius circle is zoomed to fit (the map frame is ~210 px tall). */
const RADIUS_FIT_PX = 180;

/**
 * The zoom to show a pin at: street level, or with `radiusM` the closest zoom
 * at which a circle of that radius still fits the map frame (Web Mercator,
 * 256 px tiles, as both providers use).
 */
export function pinZoom(latitude: number, radiusM?: number | null): number {
  if (!radiusM || radiusM <= 0) return PIN_ZOOM;
  const metersPerPixelAtZero = 156543.03392 * Math.cos((latitude * Math.PI) / 180);
  const fit = Math.floor(Math.log2((metersPerPixelAtZero * RADIUS_FIT_PX) / (2 * radiusM)));
  return Math.max(1, Math.min(PIN_ZOOM, fit));
}

/**
 * Where the map opens: on the stored pin at street level (zoomed out to fit
 * `radiusM` when given), else on the default centre at city level.
 */
export function initialMapView(
  value: LatLng | null,
  radiusM?: number | null
): {
  center: LatLng;
  zoom: number;
} {
  if (isValidLatLng(value)) return { center: value, zoom: pinZoom(value.latitude, radiusM) };
  return { center: DEFAULT_CENTER, zoom: DEFAULT_ZOOM };
}

/** True when a query is long enough to send to a provider. */
export function isSearchableQuery(query: string): boolean {
  return query.trim().length >= MIN_QUERY_LENGTH;
}

// ─── Photon (OpenStreetMap) ─────────────────────────────────────────────────

/**
 * Photon search URL, biased towards `bias`. No `lang`: Photon only knows
 * default/en/de/fr, and "default" (local names) is what a Chilean user wants.
 */
export function photonSearchUrl(query: string, bias: LatLng | null): string {
  const params = new URLSearchParams({
    q: query.trim(),
    limit: String(SEARCH_RESULT_LIMIT),
  });
  if (isValidLatLng(bias)) {
    params.set("lat", bias.latitude.toFixed(COORDINATE_DECIMALS));
    params.set("lon", bias.longitude.toFixed(COORDINATE_DECIMALS));
  }
  return `${PHOTON_BASE_URL}/api/?${params.toString()}`;
}

/** Photon reverse geocoding URL for a point. */
export function photonReverseUrl(point: LatLng): string {
  const params = new URLSearchParams({
    lat: point.latitude.toFixed(COORDINATE_DECIMALS),
    lon: point.longitude.toFixed(COORDINATE_DECIMALS),
  });
  return `${PHOTON_BASE_URL}/reverse?${params.toString()}`;
}

/** The properties Photon puts on a feature (all optional). */
export interface PhotonProperties {
  name?: string;
  street?: string;
  housenumber?: string;
  postcode?: string;
  city?: string;
  district?: string;
  locality?: string;
  county?: string;
  state?: string;
  country?: string;
  countrycode?: string;
  type?: string;
  osm_type?: string;
  osm_id?: number;
  osm_key?: string;
  osm_value?: string;
}

export interface PhotonFeature {
  type?: string;
  geometry?: { type?: string; coordinates?: unknown };
  properties?: PhotonProperties;
}

/** Feature types that are themselves a city or comuna, so their name is the city. */
const PHOTON_CITY_TYPES = new Set(["city", "town", "village", "hamlet", "district"]);

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function photonPoint(feature: PhotonFeature): LatLng | null {
  const coordinates = feature.geometry?.coordinates;
  if (!Array.isArray(coordinates) || coordinates.length < 2) return null;
  // GeoJSON order is [lon, lat].
  const point = { latitude: coordinates[1], longitude: coordinates[0] };
  return isValidLatLng(point) ? roundLatLng(point) : null;
}

/** City: district (Chilean comuna), else itself when a city type, else city, else county. */
function photonCity(props: PhotonProperties): string | null {
  const district = text(props.district);
  if (district) return district;
  if (props.type && PHOTON_CITY_TYPES.has(props.type)) {
    const self = text(props.name);
    if (self) return self;
  }
  return text(props.city) ?? text(props.county);
}

/** City and country of a Photon feature (reverse geocoding uses only these). */
export function photonCityCountry(feature: PhotonFeature): {
  city: string | null;
  country: string | null;
} {
  const props = feature.properties ?? {};
  return { city: photonCity(props), country: text(props.country) };
}

/** "Calle 123, Ciudad, Región, País" minus whatever repeats the label. */
function photonSecondary(props: PhotonProperties, label: string): string | null {
  const street = text(props.street);
  const streetLine = street
    ? [street, text(props.housenumber)].filter(Boolean).join(" ")
    : null;
  const parts = [
    streetLine,
    text(props.district),
    photonCity(props),
    text(props.city),
    text(props.state),
    text(props.country),
  ];
  const seen = new Set([label.toLowerCase()]);
  const kept: string[] = [];
  for (const part of parts) {
    if (!part || seen.has(part.toLowerCase())) continue;
    seen.add(part.toLowerCase());
    kept.push(part);
  }
  return kept.length > 0 ? kept.join(", ") : null;
}

/**
 * One Photon feature as a dropdown row, or null when it has no usable point
 * or nothing to call it. A nameless feature (an address) is labelled by its
 * street and number.
 */
export function photonFeatureToSuggestion(
  feature: PhotonFeature,
  index: number
): PlaceSuggestion | null {
  const point = photonPoint(feature);
  if (!point) return null;
  const props = feature.properties ?? {};
  const street = text(props.street);
  const label =
    text(props.name) ??
    (street ? [street, text(props.housenumber)].filter(Boolean).join(" ") : null);
  if (!label) return null;
  const { city, country } = photonCityCountry(feature);
  const osmId =
    props.osm_type && props.osm_id !== undefined
      ? `${props.osm_type}${props.osm_id}`
      : `i${index}`;
  return {
    id: `photon-${osmId}-${index}`,
    label,
    secondary: photonSecondary(props, label),
    pick: { name: label, city, country, ...point },
  };
}

/** A Photon response body as dropdown rows; anything malformed is skipped. */
export function parsePhotonResponse(body: unknown): PlaceSuggestion[] {
  if (typeof body !== "object" || body === null) return [];
  const features = (body as { features?: unknown }).features;
  if (!Array.isArray(features)) return [];
  const suggestions: PlaceSuggestion[] = [];
  features.forEach((feature, index) => {
    if (typeof feature !== "object" || feature === null) return;
    const suggestion = photonFeatureToSuggestion(feature as PhotonFeature, index);
    if (suggestion) suggestions.push(suggestion);
  });
  return suggestions;
}

/** City/country from a Photon reverse response's first feature; null when it has none. */
export function parsePhotonReverse(
  body: unknown
): { city: string | null; country: string | null } | null {
  if (typeof body !== "object" || body === null) return null;
  const features = (body as { features?: unknown }).features;
  if (!Array.isArray(features) || features.length === 0) return null;
  const first = features[0];
  if (typeof first !== "object" || first === null) return null;
  const result = photonCityCountry(first as PhotonFeature);
  return result.city || result.country ? result : null;
}

// ─── Google ─────────────────────────────────────────────────────────────────

/**
 * One address component in either Google shape: Places API (New) gives
 * `longText`, the Geocoder `long_name`. Callers map the latter to the former.
 */
export interface AddressPart {
  longText: string | null;
  types: readonly string[];
}

function partOfType(parts: readonly AddressPart[], type: string): string | null {
  for (const part of parts) {
    if (part.types.includes(type)) {
      const value = text(part.longText);
      if (value) return value;
    }
  }
  return null;
}

/**
 * City and country from Google address components: the locality, else the
 * second then first administrative level (comunas and regiones in Chile);
 * the country's long name.
 */
export function cityCountryFromAddressParts(parts: readonly AddressPart[]): {
  city: string | null;
  country: string | null;
} {
  return {
    city:
      partOfType(parts, "locality") ??
      partOfType(parts, "administrative_area_level_2") ??
      partOfType(parts, "administrative_area_level_1"),
    country: partOfType(parts, "country"),
  };
}

/** A city/country lookup slower than this is dropped, so Guardar is never held for long. */
export const REVERSE_LOOKUP_TIMEOUT_MS = 8000;

/** One lookup at a time: `run` replaces the one in flight, `cancel` drops it. */
export interface LookupRunner {
  /** Resolves to the task's result, or null when it failed, timed out or was replaced. */
  run: <T>(task: (signal: AbortSignal) => Promise<T>) => Promise<T | null>;
  cancel: () => void;
}

/** Reports `true` while a lookup is in flight and `false` once none is. */
export function createLookupRunner(
  onPendingChange: (pending: boolean) => void,
  timeoutMs: number = REVERSE_LOOKUP_TIMEOUT_MS
): LookupRunner {
  let current: { controller: AbortController; timer: ReturnType<typeof setTimeout> } | null = null;

  const stop = () => {
    if (!current) return false;
    clearTimeout(current.timer);
    current.controller.abort();
    current = null;
    return true;
  };

  return {
    run: async (task) => {
      stop();
      const controller = new AbortController();
      const entry = { controller, timer: setTimeout(() => controller.abort(), timeoutMs) };
      current = entry;
      onPendingChange(true);
      const aborted = new Promise<null>((resolve) =>
        controller.signal.addEventListener("abort", () => resolve(null), { once: true })
      );
      try {
        const result = await Promise.race([task(controller.signal), aborted]);
        return controller.signal.aborted ? null : result;
      } catch {
        return null;
      } finally {
        if (current === entry) {
          clearTimeout(entry.timer);
          current = null;
          onPendingChange(false);
        }
      }
    },
    cancel: () => {
      if (stop()) onPendingChange(false);
    },
  };
}
