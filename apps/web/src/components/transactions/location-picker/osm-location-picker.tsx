"use client";

import dynamic from "next/dynamic";
import {
  parsePhotonResponse,
  parsePhotonReverse,
  photonReverseUrl,
  photonSearchUrl,
} from "@/lib/location-search";
import { LocationPickerShell, MapPlaceholder } from "./location-picker-shell";
import type { LocationPickerProps, SearchAdapter } from "./types";

const OsmMap = dynamic(() => import("./osm-map"), {
  ssr: false,
  loading: () => <MapPlaceholder>Cargando mapa...</MapPlaceholder>,
});

async function fetchJson(url: string, signal: AbortSignal): Promise<unknown> {
  const res = await fetch(url, { signal, headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`Photon answered ${res.status}`);
  return res.json();
}

// Photon (komoot's OpenStreetMap geocoder) allows search-as-you-type, unlike
// Nominatim's usage policy.
const PHOTON_ADAPTER: SearchAdapter = {
  search: async (query, bias, signal) =>
    parsePhotonResponse(await fetchJson(photonSearchUrl(query, bias), signal)),
  // Photon results carry their point, so the shell never needs this.
  resolve: async (suggestion) => suggestion.pick,
  reverse: async (point, signal) =>
    parsePhotonReverse(await fetchJson(photonReverseUrl(point), signal)),
};

/** The picker without a Google key: OpenStreetMap tiles plus Photon search. */
export default function OsmLocationPicker(props: LocationPickerProps) {
  return (
    <LocationPickerShell
      {...props}
      adapter={PHOTON_ADAPTER}
      renderMap={(mapProps) => <OsmMap {...mapProps} />}
    />
  );
}
