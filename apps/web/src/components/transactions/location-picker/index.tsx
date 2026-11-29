"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import type { MapsConfig } from "@/lib/maps-config";
import { MapPlaceholder } from "./location-picker-shell";
import type { LocationPickerProps } from "./types";

// Each provider is its own chunk: a Leaflet-only dashboard never downloads the
// Google loader and vice versa.
const OsmLocationPicker = dynamic(() => import("./osm-location-picker"), {
  ssr: false,
  loading: () => <MapPlaceholder>Cargando mapa...</MapPlaceholder>,
});
const GoogleLocationPicker = dynamic(() => import("./google-location-picker"), {
  ssr: false,
  loading: () => <MapPlaceholder>Cargando mapa...</MapPlaceholder>,
});

const OSM: MapsConfig = { provider: "osm" };

// Fetched once per page load. A failure falls back to OpenStreetMap, which
// needs no configuration, and is forgotten so the next open retries.
let configPromise: Promise<MapsConfig> | null = null;
function loadMapsConfig(): Promise<MapsConfig> {
  const failed = () => {
    configPromise = null;
    return OSM;
  };
  configPromise ??= fetch("/api/maps/config", { cache: "no-store" })
    .then((res) => (res.ok ? (res.json() as Promise<MapsConfig>) : failed()))
    .then((config) => {
      if (config?.provider === "google" && typeof config.apiKey === "string") return config;
      return config?.provider === "osm" ? OSM : failed();
    })
    .catch(failed);
  return configPromise;
}

/** Search box plus map for the location form, on whichever provider is configured. */
export function LocationPicker(props: LocationPickerProps) {
  const [config, setConfig] = useState<MapsConfig | null>(null);

  useEffect(() => {
    let cancelled = false;
    void loadMapsConfig().then((loaded) => {
      if (!cancelled) setConfig(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!config) return <MapPlaceholder>Cargando mapa...</MapPlaceholder>;
  if (config.provider === "google") {
    return <GoogleLocationPicker {...props} apiKey={config.apiKey} mapId={config.mapId} />;
  }
  return <OsmLocationPicker {...props} />;
}
