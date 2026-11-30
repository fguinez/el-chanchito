"use client";

// Leaflet touches `window` on import, so this module only loads client-side
// (next/dynamic with ssr: false, from osm-location-picker.tsx).
import "leaflet/dist/leaflet.css";

import { useEffect, useRef } from "react";
import L from "leaflet";
import { Circle, MapContainer, Marker, TileLayer, useMap, useMapEvents } from "react-leaflet";
import { PIN_ZOOM, pinZoom, type LatLng } from "@/lib/location-search";
import type { MapFocus, MapViewProps } from "./types";

// Bundlers break Leaflet's default marker image URLs, so the pin is inline SVG
// (lucide's map-pin shape) instead.
const PIN_ICON = L.divIcon({
  className: "",
  html: `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="#dc2626" stroke="#ffffff" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="filter: drop-shadow(0 1px 1px rgb(0 0 0 / 0.4))"><path d="M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0"/><circle cx="12" cy="10" r="3" fill="#ffffff"/></svg>`,
  iconSize: [32, 32],
  iconAnchor: [16, 31],
});

// Not interactive, so a click inside it still moves the pin.
const RADIUS_STYLE: L.PathOptions = {
  color: "#dc2626",
  weight: 1.5,
  fillOpacity: 0.12,
  interactive: false,
};

const TILE_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a>';

function MapEvents({
  onMapPick,
  onCenterChange,
}: Pick<MapViewProps, "onMapPick" | "onCenterChange">) {
  const map = useMapEvents({
    // Leaflet reports longitudes past ±180 once the map is panned around the
    // world; wrap() brings them back into range.
    click: (event) => {
      const point = event.latlng.wrap();
      onMapPick({ latitude: point.lat, longitude: point.lng });
    },
    moveend: () => {
      const center = map.getCenter().wrap();
      onCenterChange({ latitude: center.lat, longitude: center.lng });
    },
  });
  return null;
}

function FocusController({ focus }: { focus: MapFocus | null }) {
  const map = useMap();
  useEffect(() => {
    if (!focus) return;
    map.setView(
      [focus.point.latitude, focus.point.longitude],
      focus.zoom ?? Math.max(map.getZoom(), PIN_ZOOM)
    );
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
    if (firstRef.current) {
      firstRef.current = false;
      return;
    }
    const point = pinRef.current;
    if (!point || !radiusM) return;
    map.setView([point.latitude, point.longitude], pinZoom(point.latitude, radiusM));
  }, [map, radiusM]);
  return null;
}

/** OpenStreetMap tiles through Leaflet, with a draggable pin. */
export default function OsmMap({
  pin,
  radiusM,
  initial,
  focus,
  onMapPick,
  onCenterChange,
}: MapViewProps) {
  return (
    <MapContainer
      center={[initial.center.latitude, initial.center.longitude]}
      zoom={initial.zoom}
      // The map sits in a scrolling sheet: the wheel scrolls the sheet, the
      // +/- buttons and double click zoom.
      scrollWheelZoom={false}
      className="size-full"
    >
      <TileLayer url={TILE_URL} attribution={ATTRIBUTION} maxZoom={19} />
      <MapEvents onMapPick={onMapPick} onCenterChange={onCenterChange} />
      <FocusController focus={focus} />
      <RadiusFit pin={pin} radiusM={radiusM} />
      {pin && radiusM != null && radiusM > 0 && (
        <Circle
          center={[pin.latitude, pin.longitude]}
          radius={radiusM}
          pathOptions={RADIUS_STYLE}
        />
      )}
      {pin && (
        <Marker
          position={[pin.latitude, pin.longitude]}
          icon={PIN_ICON}
          draggable
          keyboard={false}
          eventHandlers={{
            dragend: (event) => {
              const point = (event.target as L.Marker).getLatLng().wrap();
              onMapPick({ latitude: point.lat, longitude: point.lng });
            },
          }}
        />
      )}
    </MapContainer>
  );
}
