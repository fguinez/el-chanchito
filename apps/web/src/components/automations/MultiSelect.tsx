"use client";

// A checkbox list in a popover for the builder's list conditions (products,
// institutions, currencies, product kinds, merchant categories). Options may
// carry a group, shown as a heading (products under their institution); a
// search box appears once the list is long.

import { useMemo, useRef, useState } from "react";
import { ChevronsUpDown, X } from "lucide-react";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Input } from "@/components/ui/input";
import { SELECT_CLASS } from "@/components/ui/native-select";
import { cn } from "@/lib/utils";

export interface MultiOption {
  value: string;
  label: string;
  group?: string;
  /** Muted, e.g. a retired product. */
  hint?: string;
}

const SEARCH_FROM = 8;

function normalize(text: string): string {
  return text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

export function MultiSelect({
  options,
  value,
  onChange,
  placeholder = "Elige uno o más",
  "aria-label": ariaLabel,
  invalid,
  className,
}: {
  options: readonly MultiOption[];
  value: readonly string[];
  onChange: (values: string[]) => void;
  placeholder?: string;
  "aria-label"?: string;
  invalid?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const fieldRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const selected = useMemo(() => new Set(value), [value]);
  const labels = new Map(options.map((o) => [o.value, o.label]));
  // Values no longer offered (a deleted product) still show, so they can be
  // unticked instead of riding along unseen.
  const missing = value.filter((v) => !labels.has(v));

  const shown = useMemo(() => {
    const q = normalize(query.trim());
    if (!q) return options;
    return options.filter((o) =>
      normalize(`${o.label} ${o.group ?? ""}`).includes(q)
    );
  }, [options, query]);

  const groups = useMemo(() => {
    const out: { group: string | undefined; items: MultiOption[] }[] = [];
    for (const option of shown) {
      const last = out[out.length - 1];
      if (last && last.group === option.group) last.items.push(option);
      else out.push({ group: option.group, items: [option] });
    }
    return out;
  }, [shown]);

  function toggle(v: string) {
    onChange(selected.has(v) ? value.filter((x) => x !== v) : [...value, v]);
  }

  return (
    <Popover
      modal
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <PopoverAnchor asChild>
        {/* pointer-events-auto keeps the chips clickable while the modal list is open. */}
        <div
          ref={fieldRef}
          onClick={(e) => {
            if (!(e.target as HTMLElement).closest("button")) setOpen(true);
          }}
          className={cn(
            SELECT_CLASS,
            "pointer-events-auto flex h-auto min-h-9 cursor-pointer items-center gap-1 py-1 pr-2 pl-1.5 has-[:focus-visible]:border-ring has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/50",
            invalid && "border-destructive",
            className
          )}
        >
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
            {value.length === 0 && (
              <span className="truncate px-1.5 text-muted-foreground">{placeholder}</span>
            )}
            {value.map((v) => {
              const label = labels.get(v) ?? "Desconocido";
              return (
                <span
                  key={v}
                  title={label}
                  className="inline-flex max-w-full min-w-0 items-center gap-0.5 rounded-full bg-secondary py-0.5 pr-0.5 pl-2 text-xs font-medium text-secondary-foreground"
                >
                  <span className="truncate">{label}</span>
                  <button
                    type="button"
                    aria-label={`Quitar ${label}`}
                    onClick={() => toggle(v)}
                    className="rounded-full p-0.5 text-muted-foreground hover:bg-foreground/10 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
                  >
                    <X className="size-3" />
                  </button>
                </span>
              );
            })}
          </div>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={ariaLabel}
              className="flex h-7 shrink-0 items-center rounded-sm outline-none"
            >
              <ChevronsUpDown className="size-4 opacity-50" />
            </button>
          </PopoverTrigger>
        </div>
      </PopoverAnchor>
      <PopoverContent
        align="start"
        className="w-(--radix-popover-trigger-width) min-w-64 p-1"
        onInteractOutside={(e) => {
          if (fieldRef.current?.contains(e.target as Node)) e.preventDefault();
        }}
      >
        {options.length >= SEARCH_FROM && (
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Buscar"
            aria-label="Buscar opciones"
            className="mb-1 h-8"
            autoFocus
          />
        )}
        <div className="max-h-64 overflow-y-auto">
          {missing.map((v) => (
            <Item key={v} label="Desconocido" checked onToggle={() => toggle(v)} />
          ))}
          {groups.map(({ group, items }, i) => (
            <div key={`${group ?? ""}-${i}`}>
              {group && (
                <p className="px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground">
                  {group}
                </p>
              )}
              {items.map((o) => (
                <Item
                  key={o.value}
                  label={o.label}
                  hint={o.hint}
                  checked={selected.has(o.value)}
                  onToggle={() => toggle(o.value)}
                />
              ))}
            </div>
          ))}
          {shown.length === 0 && missing.length === 0 && (
            <p className="px-2 py-1.5 text-sm text-muted-foreground">Sin resultados</p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function Item({
  label,
  hint,
  checked,
  onToggle,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onToggle: () => void;
}) {
  return (
    <label className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm hover:bg-accent hover:text-accent-foreground">
      <input type="checkbox" checked={checked} onChange={onToggle} className="size-4" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
}
