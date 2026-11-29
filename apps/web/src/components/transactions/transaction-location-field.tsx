"use client";

import { useCallback, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ExternalLink, MapPin, Pencil } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { LocationPicker } from "@/components/transactions/location-picker";
import type { LocationPick } from "@/lib/location-search";
import {
  LOCATION_TEXT_MAX_LENGTH,
  formatCoordinates,
  formatLocationText,
  openStreetMapUrl,
  type TransactionLocation,
} from "@/lib/transaction-location";

const FIELD_LABELS: Record<string, string> = {
  "location.name": "Lugar",
  "location.city": "Ciudad",
  "location.country": "País",
  "location.latitude": "Coordenadas",
  "location.longitude": "Coordenadas",
};

interface Draft {
  name: string;
  city: string;
  country: string;
  latitude: number | null;
  longitude: number | null;
}

function draftOf(location: TransactionLocation | null): Draft {
  return {
    name: location?.name ?? "",
    city: location?.city ?? "",
    country: location?.country ?? "",
    latitude: location?.latitude ?? null,
    longitude: location?.longitude ?? null,
  };
}

/** Provider text clipped to what the PATCH accepts (maxLength only bounds typing). */
function clipText(value: string | null): string {
  return (value ?? "").slice(0, LOCATION_TEXT_MAX_LENGTH);
}

/** The draft with a pick merged in: only the keys the pick carries change. */
function applyPick(draft: Draft, pick: LocationPick): Draft {
  const next = { ...draft };
  if (pick.name !== undefined) next.name = clipText(pick.name);
  if (pick.city !== undefined) next.city = clipText(pick.city);
  if (pick.country !== undefined) next.country = clipText(pick.country);
  if (pick.latitude !== undefined && pick.longitude !== undefined) {
    next.latitude = pick.latitude;
    next.longitude = pick.longitude;
  }
  return next;
}

/**
 * The detail panel's "Ubicación": the stored location (hidden when there is
 * none) plus an inline form (place search, map pin, text fields) to set, edit
 * or clear it through PATCH /api/transactions/[id]. `onSaved` receives the transaction id it saved
 * and what the server stored, so a late response for another transaction can
 * be told apart.
 */
export function TransactionLocationField({
  transactionId,
  location,
  isManual,
  onSaved,
  renderRow,
}: {
  transactionId: string;
  location: TransactionLocation | null;
  isManual: boolean;
  onSaved: (
    transactionId: string,
    location: TransactionLocation | null
  ) => void;
  /** Renders a label/value row in the panel's own layout. */
  renderRow: (label: string, children: ReactNode) => ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Draft>(() => draftOf(location));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Ciudad/País typed by hand since the last pin: a late reverse lookup for
  // that pin must not overwrite them.
  const editedRef = useRef({ city: false, country: false });

  const onPick = useCallback((pick: LocationPick, source?: "reverse") => {
    const next = { ...pick };
    if (source === "reverse") {
      if (editedRef.current.city) delete next.city;
      if (editedRef.current.country) delete next.country;
    } else if (pick.latitude !== undefined || pick.city !== undefined) {
      editedRef.current = { city: false, country: false };
    }
    setDraft((current) => applyPick(current, next));
  }, []);

  const startEditing = () => {
    setDraft(draftOf(location));
    editedRef.current = { city: false, country: false };
    setError(null);
    setEditing(true);
  };

  const save = async (next: Record<string, unknown> | null) => {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/transactions/${encodeURIComponent(transactionId)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ location: next }),
        }
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        const label = body?.field ? FIELD_LABELS[body.field] : undefined;
        setError(
          label
            ? `Revisa el campo ${label}.`
            : "No se pudo guardar la ubicación."
        );
        return;
      }
      onSaved(transactionId, body.location ?? null);
      setEditing(false);
    } catch {
      setError("No se pudo guardar la ubicación.");
    } finally {
      setSaving(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const hasPin = draft.latitude !== null && draft.longitude !== null;
    void save({
      name: draft.name,
      city: draft.city,
      country: draft.country,
      latitude: hasPin ? draft.latitude : null,
      longitude: hasPin ? draft.longitude : null,
    });
  };

  if (editing) {
    const input = (
      key: "name" | "city" | "country",
      label: string,
      placeholder: string
    ) => (
      <label className="block space-y-1">
        <span className="text-xs text-muted-foreground">{label}</span>
        <Input
          value={draft[key]}
          onChange={(e) => {
            if (key !== "name") editedRef.current[key] = true;
            setDraft({ ...draft, [key]: e.target.value });
          }}
          placeholder={placeholder}
          maxLength={LOCATION_TEXT_MAX_LENGTH}
          disabled={saving}
        />
      </label>
    );
    const pin =
      draft.latitude !== null && draft.longitude !== null
        ? { latitude: draft.latitude, longitude: draft.longitude }
        : null;
    const pinText = formatCoordinates(pin);
    return (
      <form
        onSubmit={submit}
        className="space-y-2 rounded-md border p-3"
        aria-label="Editar ubicación"
      >
        <p className="text-sm font-medium">Ubicación</p>
        <LocationPicker value={pin} onPick={onPick} disabled={saving} />
        {input("name", "Lugar", "Ej: Tienda de ejemplo")}
        <div className="grid grid-cols-2 gap-2">
          {input("city", "Ciudad", "Ej: Ciudad Ficticia")}
          {input("country", "País", "Ej: Chile")}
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
                disabled={saving}
                onClick={() => setDraft({ ...draft, latitude: null, longitude: null })}
              >
                Quitar pin
              </Button>
            </>
          ) : (
            <span>Sin pin en el mapa</span>
          )}
        </div>
        {error && (
          <p role="alert" className="text-sm text-red-600">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-2 pt-1">
          <Button type="submit" size="sm" disabled={saving}>
            {saving ? "Guardando..." : "Guardar"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={saving}
            onClick={() => setEditing(false)}
          >
            Cancelar
          </Button>
          {location && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="ml-auto text-red-600"
              disabled={saving}
              onClick={() => void save(null)}
            >
              Quitar ubicación
            </Button>
          )}
        </div>
      </form>
    );
  }

  if (!location) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="text-muted-foreground"
          onClick={startEditing}
        >
          <MapPin />
          Agregar ubicación
        </Button>
        {isManual && (
          // Cleared by the user: scrapes will not fill it back in.
          <span className="text-xs text-muted-foreground">
            Ubicación quitada manualmente
          </span>
        )}
      </div>
    );
  }

  const text = formatLocationText(location);
  const coordinates = formatCoordinates(location);
  const mapUrl = openStreetMapUrl(location);
  return renderRow(
    "Ubicación",
    <span className="flex items-start gap-1">
      <span className="min-w-0 flex-1 space-y-0.5">
        {text && <span className="block">{text}</span>}
        {coordinates && mapUrl && (
          <a
            href={mapUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-4 hover:underline"
          >
            {coordinates}
            <ExternalLink className="size-3" aria-hidden />
            <span className="sr-only">(abrir en OpenStreetMap)</span>
          </a>
        )}
        {isManual && (
          <Badge variant="secondary" className="mt-0.5">
            manual
          </Badge>
        )}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="-mt-0.5 shrink-0"
        onClick={startEditing}
        aria-label="Editar ubicación"
        title="Editar ubicación"
      >
        <Pencil />
      </Button>
    </span>
  );
}
