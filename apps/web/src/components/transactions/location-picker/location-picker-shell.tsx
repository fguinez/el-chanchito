"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { LocateFixed } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatCoordinates } from "@/lib/transaction-location";
import {
  createLookupRunner,
  initialMapView,
  isValidLatLng,
  pinZoom,
  roundLatLng,
  type LatLng,
  type LocationPick,
  type LookupRunner,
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

function parseCoordinate(text: string): number {
  const trimmed = text.trim().replace(",", ".");
  return trimmed === "" ? Number.NaN : Number(trimmed);
}

/** Typed coordinates for when the map could not load. */
function ManualCoordinates({
  value,
  onSet,
  disabled,
}: {
  value: LatLng | null;
  onSet: (point: LatLng) => void;
  disabled?: boolean;
}) {
  const [latitude, setLatitude] = useState(value?.latitude.toString() ?? "");
  const [longitude, setLongitude] = useState(value?.longitude.toString() ?? "");
  const [invalid, setInvalid] = useState(false);

  const apply = () => {
    const point = { latitude: parseCoordinate(latitude), longitude: parseCoordinate(longitude) };
    if (!isValidLatLng(point)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    onSet(point);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    apply();
  };
  const field = (label: string, text: string, set: (next: string) => void, placeholder: string) => (
    <label className="block min-w-0 flex-1 space-y-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      <Input
        value={text}
        onChange={(e) => set(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        inputMode="decimal"
        aria-invalid={invalid || undefined}
        disabled={disabled}
      />
    </label>
  );

  return (
    <div className="space-y-1">
      <div className="flex items-end gap-2">
        {field("Latitud", latitude, setLatitude, "-33.000000")}
        {field("Longitud", longitude, setLongitude, "-70.000000")}
        <Button type="button" variant="outline" size="sm" onClick={apply} disabled={disabled}>
          Fijar pin
        </Button>
      </div>
      {invalid && (
        <p className="text-xs text-red-600">
          Latitud entre -90 y 90 y longitud entre -180 y 180.
        </p>
      )}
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
  onClear,
  onPendingChange,
  disabled,
  radiusM,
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
  const [initial] = useState(() => initialMapView(value, radiusM));
  const [focus, setFocus] = useState<MapFocus | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [locating, setLocating] = useState(false);
  const centerRef = useRef<LatLng>(initial.center);
  const pendingChangeRef = useRef(onPendingChange);
  useEffect(() => {
    pendingChangeRef.current = onPendingChange;
  }, [onPendingChange]);
  const lookupsRef = useRef<LookupRunner | null>(null);
  const focusKeyRef = useRef(0);
  // Bumped by every pick (pin, suggestion, geolocation); an async result
  // applies only if no newer pick happened while it was in flight.
  const pickSeqRef = useRef(0);

  useEffect(() => {
    const runner = createLookupRunner((pending) => pendingChangeRef.current?.(pending));
    lookupsRef.current = runner;
    return () => {
      pickSeqRef.current += 1;
      runner.cancel();
    };
  }, []);

  const startPick = () => {
    pickSeqRef.current += 1;
    return pickSeqRef.current;
  };

  const moveCamera = (point: LatLng) => {
    focusKeyRef.current += 1;
    setFocus({
      point,
      key: focusKeyRef.current,
      ...(radiusM ? { zoom: pinZoom(point.latitude, radiusM) } : {}),
    });
  };

  // City/country follow the pin; Lugar is left as the user wrote it. A failed
  // lookup leaves the fields alone, and a newer pin cancels an older lookup.
  const reverseGeocode = (point: LatLng, seq: number) => {
    const lookups = lookupsRef.current;
    if (!adapter || !lookups) {
      lookups?.cancel();
      return;
    }
    void lookups.run((signal) => adapter.reverse(point, signal)).then((place) => {
      if (!place || pickSeqRef.current !== seq) return;
      // Only what the lookup found: a missing city keeps the field's text.
      const pick: LocationPick = {};
      if (place.city) pick.city = place.city;
      if (place.country) pick.country = place.country;
      onPick(pick, "reverse");
    });
  };

  const pinAt = (raw: LatLng) => {
    const seq = startPick();
    const point = roundLatLng(raw);
    setMessage(null);
    onPick(point);
    reverseGeocode(point, seq);
  };

  const selectSuggestion = async (suggestion: PlaceSuggestion) => {
    if (!adapter) return;
    const seq = startPick();
    lookupsRef.current?.cancel();
    setMessage(null);
    try {
      const place = suggestion.pick ?? (await adapter.resolve(suggestion));
      if (pickSeqRef.current !== seq) return;
      lookupsRef.current?.cancel();
      if (!place) {
        setMessage("Ese lugar no tiene coordenadas; ubícalo en el mapa.");
        return;
      }
      onPick(place);
      moveCamera({ latitude: place.latitude, longitude: place.longitude });
    } catch {
      if (pickSeqRef.current !== seq) return;
      setMessage("No se pudo obtener el lugar. Puedes completar los campos a mano.");
    }
  };

  // A pending place, fix or lookup must not bring the pin or its city back.
  const clearPin = () => {
    startPick();
    lookupsRef.current?.cancel();
    setLocating(false);
    setMessage(null);
    onClear();
  };
  const pinText = formatCoordinates(value);

  const canLocate = typeof navigator !== "undefined" && "geolocation" in navigator;
  const locateMe = () => {
    const seq = startPick();
    setLocating(true);
    setMessage(null);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setLocating(false);
        if (pickSeqRef.current !== seq) return;
        const point = roundLatLng({
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
        });
        pinAt(point);
        moveCamera(point);
      },
      () => {
        setLocating(false);
        if (pickSeqRef.current !== seq) return;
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
        <div className="space-y-2 rounded-md border bg-muted p-3">
          <div className="text-xs text-muted-foreground">{notice}</div>
          <ManualCoordinates
            key={value ? `${value.latitude},${value.longitude}` : "none"}
            value={value}
            onSet={(point) => {
              startPick();
              lookupsRef.current?.cancel();
              setMessage(null);
              onPick(roundLatLng(point));
            }}
            disabled={disabled}
          />
        </div>
      ) : (
        <div className={MAP_FRAME_CLASS}>
          <MapSlot
            render={renderMap}
            pin={value}
            radiusM={radiusM ?? null}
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
          {message ?? (notice ? null : "Haz clic en el mapa o arrastra el pin para ajustar.")}
        </p>
        {canLocate && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="text-muted-foreground"
            onClick={locateMe}
            // While the provider loads this shell is replaced, which would drop the fix.
            disabled={disabled || locating || (!adapter && !notice)}
          >
            <LocateFixed />
            {locating ? "Ubicando..." : "Usar mi ubicación"}
          </Button>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {pinText ? (
          <>
            <span className="tabular-nums">{pinText}</span>
            <Button
              type="button"
              variant="link"
              size="xs"
              className="h-auto px-0 text-xs text-muted-foreground"
              disabled={disabled}
              onClick={clearPin}
            >
              Quitar pin
            </Button>
          </>
        ) : (
          <span>Sin pin en el mapa</span>
        )}
      </div>
    </div>
  );
}
