import type { ReactNode } from "react";
import type { LatLng, LocationPick, PlaceSuggestion } from "@/lib/location-search";

/** The picker's contract with the location form, whatever the provider. */
export interface LocationPickerProps {
  /** The form's current pin; null when there is none. */
  value: LatLng | null;
  /**
   * Merges what changed into the form (only the keys present). `reverse` marks
   * a city/country lookup for a dropped pin, which must not overwrite a field
   * the user edited since.
   */
  onPick: (pick: LocationPick, source?: "reverse") => void;
  /** Drops the pin (coordinates only); the picker cancels its pending work first. */
  onClear: () => void;
  /** True while a city/country lookup for the pin is in flight. */
  onPendingChange?: (pending: boolean) => void;
  disabled?: boolean;
  /** Draws a circle of this many metres around the pin (e.g. a "near" radius). */
  radiusM?: number | null;
}

/** One provider's search and geocoding, behind the shared picker shell. */
export interface SearchAdapter {
  search: (
    query: string,
    bias: LatLng | null,
    signal: AbortSignal
  ) => Promise<PlaceSuggestion[]>;
  /** The full location of a suggestion; null when the provider has no point for it. */
  resolve: (suggestion: PlaceSuggestion) => Promise<(LocationPick & LatLng) | null>;
  /** City/country around a point; null when the provider knows neither. */
  reverse: (
    point: LatLng,
    signal: AbortSignal
  ) => Promise<{ city: string | null; country: string | null } | null>;
}

/** A request to move the camera onto a point; `key` changes on every request. */
export interface MapFocus {
  point: LatLng;
  key: number;
  /** The zoom to use; without it the map zooms in to at least street level. */
  zoom?: number;
}

/** What the shell hands each provider's map. */
export interface MapViewProps {
  pin: LatLng | null;
  /** A circle around the pin, in metres; null draws none. */
  radiusM: number | null;
  /** Camera at mount; later moves come through `focus`. */
  initial: { center: LatLng; zoom: number };
  focus: MapFocus | null;
  /** A click on the map or the end of a pin drag. */
  onMapPick: (point: LatLng) => void;
  /** The camera's centre after each move (biases the search). */
  onCenterChange: (center: LatLng) => void;
}

export type RenderMap = (props: MapViewProps) => ReactNode;
