// Map provider for the location picker, read from the env per request (never NEXT_PUBLIC_*).

/** Google Maps with a key, OpenStreetMap otherwise. */
export type MapsConfig =
  | { provider: "google"; apiKey: string; mapId: string | null }
  | { provider: "osm" };

export function readMapsConfig(
  env: Record<string, string | undefined> = process.env
): MapsConfig {
  const apiKey = env.GOOGLE_MAPS_API_KEY?.trim();
  if (!apiKey) return { provider: "osm" };
  const mapId = env.GOOGLE_MAPS_MAP_ID?.trim() || null;
  return { provider: "google", apiKey, mapId };
}
