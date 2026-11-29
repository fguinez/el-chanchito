"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import type { MapsConfig } from "@/lib/maps-config";
import { Button } from "@/components/ui/button";
import { LocationPickerShell, MapPlaceholder } from "./location-picker-shell";
import type { LocationPickerProps } from "./types";

function MapLoading() {
  return (
    <div className="flex size-full items-center justify-center text-xs text-muted-foreground">
      Cargando mapa...
    </div>
  );
}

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

// Fetched once per page load. Only an explicit {provider: "osm"} selects
// OpenStreetMap: on a failed or malformed answer the picker says so instead of
// sending searches to a provider nobody chose, and the next try fetches again.
let configPromise: Promise<MapsConfig> | null = null;
function loadMapsConfig(): Promise<MapsConfig> {
  configPromise ??= fetch("/api/maps/config", { cache: "no-store" })
    .then(async (res) => {
      if (!res.ok) throw new Error(`maps config answered ${res.status}`);
      const config = (await res.json()) as Partial<MapsConfig> | null;
      if (config?.provider === "google" && typeof config.apiKey === "string") {
        return { provider: "google", apiKey: config.apiKey, mapId: config.mapId ?? null } as const;
      }
      if (config?.provider === "osm") return { provider: "osm" } as const;
      throw new Error("maps config is malformed");
    })
    .catch((error: unknown) => {
      configPromise = null;
      throw error;
    });
  return configPromise;
}

type ConfigState = { status: "loading" } | { status: "error" } | { status: "ready"; config: MapsConfig };

/** Search box plus map for the location form, on whichever provider is configured. */
export function LocationPicker(props: LocationPickerProps) {
  const [state, setState] = useState<ConfigState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    loadMapsConfig().then(
      (config) => {
        if (!cancelled) setState({ status: "ready", config });
      },
      () => {
        if (!cancelled) setState({ status: "error" });
      }
    );
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  if (state.status === "loading") {
    return (
      <LocationPickerShell
        {...props}
        adapter={null}
        renderMap={() => <MapLoading />}
      />
    );
  }
  if (state.status === "error") {
    return (
      <LocationPickerShell
        {...props}
        adapter={null}
        renderMap={() => null}
        notice={
          <span className="flex flex-wrap items-center gap-2">
            No se pudo cargar la configuración del mapa. Puedes completar los campos a mano.
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => {
                setState({ status: "loading" });
                setAttempt((n) => n + 1);
              }}
            >
              Reintentar
            </Button>
          </span>
        }
      />
    );
  }
  const { config } = state;
  if (config.provider === "google") {
    return <GoogleLocationPicker {...props} apiKey={config.apiKey} mapId={config.mapId} />;
  }
  return <OsmLocationPicker {...props} />;
}
