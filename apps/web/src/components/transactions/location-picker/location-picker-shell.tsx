"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { LocateFixed } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  initialMapView,
  roundLatLng,
  type LatLng,
  type PlaceSuggestion,
} from "@/lib/location-search";
import { LocationSearchBox } from "./location-search-box";
import type {
  LocationPickerProps,
  MapFocus,
  MapViewProps,
  RenderMap,
  SearchAdapter,
} from "./types";

const MAP_FRAME_CLASS =
  "relative isolate h-[210px] overflow-hidden rounded-md border bg-muted";

/** Same frame as the map, for loading and failure states. */
export function MapPlaceholder({ children }: { children: ReactNode }) {
  return (
    <div
      className={`${MAP_FRAME_CLASS} flex items-center justify-center p-4 text-center text-xs text-muted-foreground`}
    >
      {children}
    </div>
  );
}

/** Calls the provider's map renderer as a component, so its props are not read during the shell's render. */
function MapSlot({ render, ...props }: MapViewProps & { render: RenderMap }) {
  return render(props);
}

/**
 * Provider-agnostic picker: search box, map frame and "Usar mi ubicación".
 * Owns what happens on a pick (form update, camera move, reverse geocoding);
 * the provider only supplies the adapter and draws the map.
 */
export function LocationPickerShell({
  value,
  onPick,
  disabled,
  adapter,
  renderMap,
  notice,
}: LocationPickerProps & {
  /** Null while the provider loads: search stays disabled. */
  adapter: SearchAdapter | null;
  renderMap: RenderMap;
  /** Replaces the map, e.g. when the provider failed to load. */
  notice?: ReactNode;
}) {
  const [initial] = useState(() => initialMapView(value));
  const [focus, setFocus] = useState<MapFocus | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [locating, setLocating] = useState(false);
  const centerRef = useRef<LatLng>(initial.center);
  const reverseRef = useRef<AbortController | null>(null);
  const focusKeyRef = useRef(0);

  useEffect(() => () => reverseRef.current?.abort(), []);

  const moveCamera = (point: LatLng) => {
    focusKeyRef.current += 1;
    setFocus({ point, key: focusKeyRef.current });
  };

  // City/country follow the pin; Lugar is left as the user wrote it. A failed
  // lookup leaves the fields alone, and a newer pin cancels an older lookup.
  const reverseGeocode = (point: LatLng) => {
    reverseRef.current?.abort();
    if (!adapter) return;
    const controller = new AbortController();
    reverseRef.current = controller;
    adapter.reverse(point, controller.signal).then(
      (place) => {
        if (controller.signal.aborted || !place) return;
        onPick({ city: place.city, country: place.country });
      },
      () => {}
    );
  };

  const pinAt = (raw: LatLng) => {
    const point = roundLatLng(raw);
    setMessage(null);
    onPick(point);
    reverseGeocode(point);
  };

  const selectSuggestion = async (suggestion: PlaceSuggestion) => {
    if (!adapter) return;
    reverseRef.current?.abort();
    setMessage(null);
    try {
      const place = suggestion.pick ?? (await adapter.resolve(suggestion));
      if (!place) {
        setMessage("Ese lugar no tiene coordenadas; ubícalo en el mapa.");
        return;
      }
      onPick(place);
      moveCamera({ latitude: place.latitude, longitude: place.longitude });
    } catch {
      setMessage("No se pudo obtener el lugar. Puedes completar los campos a mano.");
    }
  };

  const canLocate = typeof navigator !== "undefined" && "geolocation" in navigator;
  const locateMe = () => {
    setLocating(true);
    setMessage(null);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setLocating(false);
        const point = roundLatLng({
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
        });
        pinAt(point);
        moveCamera(point);
      },
      () => {
        setLocating(false);
        setMessage("No se pudo obtener tu ubicación.");
      },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  };

  return (
    <div className="space-y-2">
      <LocationSearchBox
        search={
          adapter
            ? (query, signal) => adapter.search(query, value ?? centerRef.current, signal)
            : null
        }
        onSelect={(suggestion) => void selectSuggestion(suggestion)}
        disabled={disabled}
        unavailable={!!notice}
      />
      {notice ? (
        <MapPlaceholder>{notice}</MapPlaceholder>
      ) : (
        <div className={MAP_FRAME_CLASS}>
          <MapSlot
            render={renderMap}
            pin={value}
            initial={initial}
            focus={focus}
            onMapPick={pinAt}
            onCenterChange={(center) => {
              centerRef.current = center;
            }}
          />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-xs text-muted-foreground">
          {message ?? "Haz clic en el mapa o arrastra el pin para ajustar."}
        </p>
        {canLocate && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="text-muted-foreground"
            onClick={locateMe}
            disabled={disabled || locating}
          >
            <LocateFixed />
            {locating ? "Ubicando..." : "Usar mi ubicación"}
          </Button>
        )}
      </div>
    </div>
  );
}
