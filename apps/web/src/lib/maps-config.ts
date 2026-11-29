// Which map provider the transaction location picker loads. Read from the env
// at request time (GET /api/maps/config), never NEXT_PUBLIC_*, so a Docker
// image needs no rebuild to switch provider.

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
