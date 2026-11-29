"use client";

import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import {
  APILoadingStatus,
  APIProvider,
  AdvancedMarker,
  Circle,
  ColorScheme,
  Map as GoogleMap,
  useApiLoadingStatus,
  useMap,
  useMapsLibrary,
} from "@vis.gl/react-google-maps";
import {
  PIN_ZOOM,
  pinZoom,
  cityCountryFromAddressParts,
  roundLatLng,
  type LatLng,
  type PlaceSuggestion,
} from "@/lib/location-search";
import { LocationPickerShell } from "./location-picker-shell";
import type { LocationPickerProps, MapFocus, MapViewProps, SearchAdapter } from "./types";

/** Google's shared demo map id: AdvancedMarker needs some map id to render. */
const DEMO_MAP_ID = "DEMO_MAP_ID";
/** Radius of the search bias around the pin or the map centre. */
const BIAS_RADIUS_METERS = 50_000;
/** Google expires an autocomplete session after a few minutes; renew before that. */
const SESSION_TOKEN_MAX_AGE_MS = 3 * 60 * 1000;

const toLiteral = (point: LatLng): google.maps.LatLngLiteral => ({
  lat: point.latitude,
  lng: point.longitude,
});

function abortError(): DOMException {
  return new DOMException("Aborted", "AbortError");
}

/** The dashboard's own theme (the `dark` class on <html>), not the OS one. */
function subscribeToTheme(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  return () => observer.disconnect();
}
function useDarkTheme(): boolean {
  return useSyncExternalStore(
    subscribeToTheme,
    () => document.documentElement.classList.contains("dark"),
    () => false
  );
}

function FocusController({ focus }: { focus: MapFocus | null }) {
  const map = useMap();
  useEffect(() => {
    if (!map || !focus) return;
    map.panTo(toLiteral(focus.point));
    map.setZoom(focus.zoom ?? Math.max(map.getZoom() ?? 0, PIN_ZOOM));
  }, [map, focus]);
  return null;
}

/** Re-fits the camera to the circle when the radius changes (not on mount,
 *  nor when the pin moves: the user is placing it). */
function RadiusFit({ pin, radiusM }: { pin: LatLng | null; radiusM: number | null }) {
  const map = useMap();
  const pinRef = useRef(pin);
  const firstRef = useRef(true);
  useEffect(() => {
    pinRef.current = pin;
  }, [pin]);
  useEffect(() => {
    if (!map) return;
    if (firstRef.current) {
      firstRef.current = false;
      return;
    }
    const point = pinRef.current;
    if (!point || !radiusM) return;
    map.panTo(toLiteral(point));
    map.setZoom(pinZoom(point.latitude, radiusM));
  }, [map, radiusM]);
  return null;
}

function GoogleMapView({
  mapId,
  pin,
  radiusM,
  initial,
  focus,
  onMapPick,
  onCenterChange,
}: MapViewProps & { mapId: string }) {
  const dark = useDarkTheme();
  return (
    <GoogleMap
      className="size-full"
      mapId={mapId}
      defaultCenter={toLiteral(initial.center)}
      defaultZoom={initial.zoom}
      colorScheme={dark ? ColorScheme.DARK : ColorScheme.LIGHT}
      // In a scrolling sheet: one finger / plain wheel scrolls the page.
      gestureHandling="cooperative"
      clickableIcons={false}
      streetViewControl={false}
      mapTypeControl={false}
      fullscreenControl={false}
      onClick={(event) => {
        const point = event.detail.latLng;
        if (point) onMapPick({ latitude: point.lat, longitude: point.lng });
      }}
      onCameraChanged={(event) =>
        onCenterChange({
          latitude: event.detail.center.lat,
          longitude: event.detail.center.lng,
        })
      }
    >
      <FocusController focus={focus} />
      <RadiusFit pin={pin} radiusM={radiusM} />
      {pin && radiusM != null && radiusM > 0 && (
        <Circle
          center={toLiteral(pin)}
          radius={radiusM}
          // Not clickable, so a click inside it still moves the pin.
          clickable={false}
          strokeColor="#dc2626"
          strokeWeight={1.5}
          fillColor="#dc2626"
          fillOpacity={0.12}
        />
      )}
      {pin && (
        <AdvancedMarker
          position={toLiteral(pin)}
          draggable
          title="Arrastra para ajustar"
          onDragEnd={(event) => {
            if (event.latLng) {
              onMapPick({ latitude: event.latLng.lat(), longitude: event.latLng.lng() });
            }
          }}
        />
      )}
    </GoogleMap>
  );
}

/** Places API (New) search and the Geocoder, once their libraries load. */
function useGoogleAdapter(): SearchAdapter | null {
  const places = useMapsLibrary("places");
  const geocoding = useMapsLibrary("geocoding");
  // One session token per search-and-pick, so Google bills it as one session.
  const tokenRef = useRef<{
    token: google.maps.places.AutocompleteSessionToken;
    createdAt: number;
  } | null>(null);
  const predictionsRef = useRef(new globalThis.Map<string, google.maps.places.PlacePrediction>());

  return useMemo(() => {
    if (!places || !geocoding) return null;
    const geocoder = new geocoding.Geocoder();
    return {
      search: async (query, bias, signal) => {
        const now = Date.now();
        if (!tokenRef.current || now - tokenRef.current.createdAt > SESSION_TOKEN_MAX_AGE_MS) {
          tokenRef.current = { token: new places.AutocompleteSessionToken(), createdAt: now };
        }
        const { suggestions } = await places.AutocompleteSuggestion.fetchAutocompleteSuggestions({
          input: query,
          sessionToken: tokenRef.current.token,
          language: "es",
          ...(bias && { locationBias: { center: toLiteral(bias), radius: BIAS_RADIUS_METERS } }),
        });
        if (signal.aborted) throw abortError();
        predictionsRef.current.clear();
        const results: PlaceSuggestion[] = [];
        for (const suggestion of suggestions) {
          const prediction = suggestion.placePrediction;
          if (!prediction) continue;
          predictionsRef.current.set(prediction.placeId, prediction);
          results.push({
            id: prediction.placeId,
            label: prediction.mainText?.text ?? prediction.text.text,
            secondary: prediction.secondaryText?.text ?? null,
            pick: null,
          });
        }
        return results;
      },
      resolve: async (suggestion) => {
        const prediction = predictionsRef.current.get(suggestion.id);
        if (!prediction) return null;
        const place = prediction.toPlace();
        // Fetching the details closes the session; the next search starts a new one.
        tokenRef.current = null;
        await place.fetchFields({ fields: ["displayName", "location", "addressComponents"] });
        if (!place.location) return null;
        const parts = (place.addressComponents ?? []).map((part) => ({
          longText: part.longText,
          types: part.types,
        }));
        return {
          name: place.displayName ?? suggestion.label,
          ...cityCountryFromAddressParts(parts),
          ...roundLatLng({ latitude: place.location.lat(), longitude: place.location.lng() }),
        };
      },
      reverse: async (point, signal) => {
        const { results } = await geocoder.geocode({ location: toLiteral(point), language: "es" });
        if (signal.aborted) throw abortError();
        // Results run from most to least specific; the first locality wins.
        const parts = results.flatMap((result) =>
          result.address_components.map((part) => ({ longText: part.long_name, types: part.types }))
        );
        const place = cityCountryFromAddressParts(parts);
        return place.city || place.country ? place : null;
      },
    } satisfies SearchAdapter;
  }, [places, geocoding]);
}

function GooglePickerBody({
  mapId,
  ...props
}: LocationPickerProps & { mapId: string }) {
  const status = useApiLoadingStatus();
  const adapter = useGoogleAdapter();
  const failed = status === APILoadingStatus.FAILED || status === APILoadingStatus.AUTH_FAILURE;
  return (
    <LocationPickerShell
      {...props}
      adapter={failed ? null : adapter}
      notice={
        failed
          ? "No se pudo cargar Google Maps (revisa GOOGLE_MAPS_API_KEY). Puedes completar los campos a mano."
          : undefined
      }
      renderMap={(mapProps) => <GoogleMapView {...mapProps} mapId={mapId} />}
    />
  );
}

/** The picker with a Google key: Google map, Places search, Geocoder. */
export default function GoogleLocationPicker({
  apiKey,
  mapId,
  ...props
}: LocationPickerProps & { apiKey: string; mapId: string | null }) {
  return (
    <APIProvider apiKey={apiKey} language="es">
      <GooglePickerBody {...props} mapId={mapId ?? DEMO_MAP_ID} />
    </APIProvider>
  );
}
