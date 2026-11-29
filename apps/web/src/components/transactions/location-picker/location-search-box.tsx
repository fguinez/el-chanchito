"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Loader2, Search } from "lucide-react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  SEARCH_DEBOUNCE_MS,
  isSearchableQuery,
  type PlaceSuggestion,
} from "@/lib/location-search";

type Status = "idle" | "loading" | "done" | "error";

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

/**
 * Place search as an ARIA combobox: debounced, stale requests aborted, arrows
 * move through the list, Enter picks, Escape closes the list (not the sheet).
 */
export function LocationSearchBox({
  search,
  onSelect,
  disabled,
  unavailable,
}: {
  /** Null while the provider is still loading. */
  search: ((query: string, signal: AbortSignal) => Promise<PlaceSuggestion[]>) | null;
  onSelect: (suggestion: PlaceSuggestion) => void;
  disabled?: boolean;
  /** The provider failed to load: say so instead of "loading". */
  unavailable?: boolean;
}) {
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const [query, setQuery] = useState("");
  const [suggestions, setSuggestions] = useState<PlaceSuggestion[]>([]);
  const [status, setStatus] = useState<Status>("idle");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);

  const cancelPending = () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    controllerRef.current?.abort();
    controllerRef.current = null;
  };

  useEffect(() => cancelPending, []);

  const close = () => {
    setOpen(false);
    setActive(-1);
  };

  // Radix closes the sheet from a capture-phase listener on document, which
  // runs before the input's own handler; a window capture listener runs first.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || document.activeElement !== inputRef.current) return;
      event.stopPropagation();
      event.preventDefault();
      setOpen(false);
      setActive(-1);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open]);

  const runSearch = (text: string) => {
    if (!search) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    setStatus("loading");
    setOpen(true);
    search(text, controller.signal).then(
      (results) => {
        if (controller.signal.aborted) return;
        setSuggestions(results);
        setActive(results.length > 0 ? 0 : -1);
        setStatus("done");
      },
      (error: unknown) => {
        if (controller.signal.aborted || isAbort(error)) return;
        setSuggestions([]);
        setActive(-1);
        setStatus("error");
      }
    );
  };

  const onChange = (text: string) => {
    setQuery(text);
    cancelPending();
    if (!isSearchableQuery(text)) {
      setSuggestions([]);
      setStatus("idle");
      close();
      return;
    }
    timerRef.current = setTimeout(() => runSearch(text.trim()), SEARCH_DEBOUNCE_MS);
  };

  const choose = (suggestion: PlaceSuggestion) => {
    cancelPending();
    setQuery(suggestion.label);
    setSuggestions([]);
    setStatus("idle");
    close();
    onSelect(suggestion);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      // Never submit the location form from the search box.
      event.preventDefault();
      if (open && active >= 0 && suggestions[active]) choose(suggestions[active]);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (suggestions.length === 0) return;
      event.preventDefault();
      setOpen(true);
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((current) => (current + step + suggestions.length) % suggestions.length);
    }
  };

  const showList = open && status !== "idle";
  const optionId = (index: number) => `${listId}-option-${index}`;

  return (
    <div className="relative">
      <Search
        className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
        aria-hidden
      />
      <Input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-label="Buscar lugar"
        aria-autocomplete="list"
        aria-expanded={showList}
        aria-controls={listId}
        aria-activedescendant={showList && active >= 0 ? optionId(active) : undefined}
        autoComplete="off"
        spellCheck={false}
        placeholder={
          search
            ? "Buscar lugar o dirección"
            : unavailable
              ? "Buscador no disponible"
              : "Cargando buscador..."
        }
        value={query}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        onFocus={() => {
          if (suggestions.length > 0) setOpen(true);
        }}
        onBlur={close}
        disabled={disabled || !search}
        className="pl-8 pr-8"
      />
      {status === "loading" && (
        <Loader2
          className="absolute right-2.5 top-1/2 size-4 -translate-y-1/2 animate-spin text-muted-foreground"
          aria-hidden
        />
      )}
      <ul
        id={listId}
        role="listbox"
        aria-label="Lugares sugeridos"
        hidden={!showList}
        className="absolute inset-x-0 top-full z-20 mt-1 max-h-64 overflow-y-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md"
      >
        {suggestions.map((suggestion, index) => (
          <li
            key={suggestion.id}
            id={optionId(index)}
            role="option"
            aria-selected={index === active}
            // Keep focus in the input so blur does not close the list first.
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => setActive(index)}
            onClick={() => choose(suggestion)}
            className={cn(
              "cursor-pointer rounded-sm px-2 py-1.5 text-sm",
              index === active && "bg-accent text-accent-foreground"
            )}
          >
            <span className="block truncate">{suggestion.label}</span>
            {suggestion.secondary && (
              <span className="block truncate text-xs text-muted-foreground">
                {suggestion.secondary}
              </span>
            )}
          </li>
        ))}
        {status === "loading" && suggestions.length === 0 && (
          <li role="presentation" className="px-2 py-1.5 text-sm text-muted-foreground">
            Buscando...
          </li>
        )}
        {status === "done" && suggestions.length === 0 && (
          <li role="presentation" className="px-2 py-1.5 text-sm text-muted-foreground">
            Sin resultados
          </li>
        )}
        {status === "error" && (
          <li role="presentation" className="px-2 py-1.5 text-sm text-muted-foreground">
            No se pudo buscar. Puedes completar los campos a mano.
          </li>
        )}
      </ul>
    </div>
  );
}
