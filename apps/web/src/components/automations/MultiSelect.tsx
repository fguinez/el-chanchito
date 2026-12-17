"use client";

// A checkbox list in a popover for the builder's list conditions (products,
// institutions, currencies, product kinds, merchant categories). Options may
// carry a group, shown as a heading (products under their institution); a
// search box appears once the list is long, and from it the arrow keys,
// Shift, Cmd/Ctrl+A and Backspace walk, select and remove the chips. Enter
// there picks the first result; ArrowDown walks into the checkboxes.
//
// With `tree`, groups become selectable rows (see tree-select.ts): collapsed
// by default, opened by their chevron or Right/Left, shown open while
// searching; a picked group is one chip.

import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronRight, ChevronsUpDown, X } from "lucide-react";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Input } from "@/components/ui/input";
import { SELECT_CLASS } from "@/components/ui/native-select";
import { cn } from "@/lib/utils";
import { type ChipSelection, chipKeyAction, selectionRange } from "./chip-keys";
import { listKeyAction, searchKeyAction, treeKeyAction } from "./list-keys";
import { groupState, toggleChild, toggleGroup } from "./tree-select";

export interface MultiOption {
  value: string;
  label: string;
  group?: string;
  /** Muted, e.g. a retired product. */
  hint?: string;
}

/** One selectable group of the tree mode. */
export interface MultiTreeGroup {
  /** What gets stored when the whole group is picked. */
  value: string;
  /** Its heading; the options whose `group` equals it are its children. */
  label: string;
  /** Its chip when picked whole. */
  chip: string;
  /** Values outside its children that picking it whole also covers. */
  covers?: (value: string) => boolean;
}

export interface MultiTree {
  /** In display order. */
  groups: readonly MultiTreeGroup[];
  /** The note shown once unticking a child splits a picked group. */
  splitNote: (group: MultiTreeGroup) => string;
}

interface TreeGroupView extends MultiTreeGroup {
  children: MultiOption[];
}

type FirstPick =
  | { kind: "option"; option: MultiOption }
  | { kind: "group"; group: TreeGroupView };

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
  tree: treeConfig,
}: {
  options: readonly MultiOption[];
  value: readonly string[];
  onChange: (values: string[]) => void;
  placeholder?: string;
  "aria-label"?: string;
  invalid?: boolean;
  className?: string;
  /** Opt-in: selectable, collapsible groups (see MultiTree). */
  tree?: MultiTree;
}) {
  const [open, setOpen] = useState(false);
  const fieldRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // Index of a chip removed from the keyboard, so focus lands on its neighbour
  // instead of falling back to <body> when the chip unmounts.
  const refocusAt = useRef<number | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  // Checkbox toggled with Enter, refocused if its row unmounts (a missing value).
  const listRefocus = useRef<number | null>(null);
  const summaryId = useId();
  const pickHintId = useId();
  const [query, setQuery] = useState("");
  // Chips under the keyboard cursor while focus stays in the search box.
  const [selection, setSelection] = useState<ChipSelection | null>(null);
  // Spoken in the list while it is open (the modal may hide the field), else in
  // the field. Each one gets a fresh node so a repeated text is said again.
  const [announcement, setAnnouncement] = useState<{ text: string; id: number } | null>(null);
  const announceId = useRef(0);
  if (selection !== null && selectionRange(selection)[1] >= value.length) setSelection(null);
  const [selLo, selHi] = selection ? selectionRange(selection) : [-1, -2];
  const selected = useMemo(() => new Set(value), [value]);
  const labels = new Map(options.map((o) => [o.value, o.label]));
  for (const g of treeConfig?.groups ?? []) labels.set(g.value, g.chip);
  // Tree mode: groups the user opened, and the note after splitting a group.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [splitNote, setSplitNote] = useState<{ group: string; text: string } | null>(null);
  // Values no longer offered (a deleted product) still show, so they can be
  // unticked instead of riding along unseen.
  const missing = value.filter((v) => !labels.has(v));
  // Numbered when there are several, so their chips and remove buttons differ.
  const labelOf = (v: string) => {
    const known = labels.get(v);
    if (known !== undefined) return known;
    return missing.length > 1 ? `Desconocido ${missing.indexOf(v) + 1}` : "Desconocido";
  };

  useEffect(() => {
    const at = refocusAt.current;
    if (at === null) return;
    refocusAt.current = null;
    const removes = fieldRef.current?.querySelectorAll<HTMLButtonElement>("[data-chip-remove]");
    const next = removes?.[Math.min(at, removes.length - 1)] ?? triggerRef.current;
    next?.focus();
  }, [value]);

  useEffect(() => {
    const at = listRefocus.current;
    if (at === null) return;
    listRefocus.current = null;
    if (listRef.current?.contains(document.activeElement)) return;
    const boxes = checkboxes();
    const next = boxes[Math.min(at, boxes.length - 1)] ?? searchRef.current;
    next?.focus();
  }, [value]);

  const q = normalize(query.trim());
  const searching = q !== "";

  const shown = useMemo(() => {
    if (!q) return options;
    return options.filter((o) =>
      normalize(`${o.label} ${o.group ?? ""}`).includes(q)
    );
  }, [options, q]);

  const tree = useMemo(() => {
    if (!treeConfig) return null;
    const byLabel = new Map(
      treeConfig.groups.map((g): [string, TreeGroupView] => [g.label, { ...g, children: [] }])
    );
    const loose: MultiOption[] = [];
    for (const option of options) {
      const group = option.group === undefined ? undefined : byLabel.get(option.group);
      if (group) group.children.push(option);
      else loose.push(option);
    }
    return { groups: [...byLabel.values()], loose };
  }, [treeConfig, options]);

  // What the tree shows: while searching, each hit under its (open) group.
  const treeView = useMemo(() => {
    if (!tree) return null;
    const hits = new Set(shown);
    return {
      loose: tree.loose.filter((o) => hits.has(o)),
      groups: tree.groups.flatMap((g) => {
        if (!searching) return [{ group: g, kids: g.children, nameHit: false }];
        const kids = g.children.filter((o) => hits.has(o));
        const nameHit = normalize(g.label).includes(q);
        return kids.length > 0 || nameHit ? [{ group: g, kids, nameHit }] : [];
      }),
    };
  }, [tree, shown, searching, q]);

  // What Enter in the search box picks: the first row the query hits.
  const firstPick = useMemo((): FirstPick | null => {
    if (!searching) return null;
    if (!treeView) return shown[0] ? { kind: "option", option: shown[0] } : null;
    if (treeView.loose[0]) return { kind: "option", option: treeView.loose[0] };
    const first = treeView.groups[0];
    if (!first) return null;
    return first.nameHit
      ? { kind: "group", group: first.group }
      : { kind: "option", option: first.kids[0] };
  }, [searching, shown, treeView]);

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
    setSelection(null);
    onChange(selected.has(v) ? value.filter((x) => x !== v) : [...value, v]);
  }

  const childValues = (g: TreeGroupView) => g.children.map((c) => c.value);

  function toggleTreeGroup(g: TreeGroupView) {
    setSelection(null);
    if (!selected.has(g.value) && splitNote?.group === g.value) setSplitNote(null);
    onChange(toggleGroup(value, g.value, childValues(g), g.covers));
  }

  function toggleTreeChild(g: TreeGroupView, child: string) {
    setSelection(null);
    const { values, split } = toggleChild(value, g.value, childValues(g), child);
    if (split && treeConfig) {
      const text = treeConfig.splitNote(g);
      setSplitNote({ group: g.value, text });
      announce(text);
    }
    onChange(values);
  }

  function setOpenGroup(group: string, open: boolean) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (open) next.add(group);
      else next.delete(group);
      return next;
    });
  }

  function announce(text: string) {
    announceId.current += 1;
    setAnnouncement({ text, id: announceId.current });
  }

  function removeChip(v: string) {
    announce(`Quitado: ${labelOf(v)}`);
    onChange(value.filter((x) => x !== v));
  }

  const chipHint = (v: string) => `${labelOf(v)}. Retroceso para quitar`;
  const selectionHint = (from: number, to: number) =>
    from === to ? chipHint(value[from]) : `${to - from + 1} seleccionados. Retroceso para quitar`;

  function checkboxes(): HTMLInputElement[] {
    return Array.from(
      listRef.current?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]') ?? []
    );
  }

  function focusBox(box: HTMLInputElement | undefined) {
    if (!box) return;
    box.focus({ preventScroll: true });
    box.scrollIntoView({ block: "nearest" });
  }

  function onSearchKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const action = chipKeyAction(e, { query, count: value.length, selection });
    if (!action) {
      const list = searchKeyAction(e, {
        query: selection === null ? query : "",
        results: tree ? (firstPick ? 1 : 0) : shown.length,
        items: checkboxes().length,
      });
      if (!list) return;
      e.preventDefault();
      e.stopPropagation();
      if (list.type === "pick" && firstPick) {
        if (firstPick.kind === "group") {
          const g = firstPick.group;
          announce(`${selected.has(g.value) ? "Quitado" : "Agregado"}: ${g.chip}`);
          toggleTreeGroup(g);
        } else {
          const first = firstPick.option;
          const parent = tree?.groups.find((g) => g.children.includes(first));
          const on = selected.has(first.value) || (parent !== undefined && selected.has(parent.value));
          announce(`${on ? "Quitado" : "Agregado"}: ${first.label}`);
          if (parent) toggleTreeChild(parent, first.value);
          else toggle(first.value);
        }
        setQuery("");
      } else if (list.type === "list") {
        setSelection(null);
        focusBox(checkboxes()[0]);
      }
      return;
    }
    // A printable key that only clears still types; everything else is ours.
    if (!(action.type === "clear" && e.key.length === 1)) e.preventDefault();
    if (action.type === "select") {
      setSelection({ anchor: action.anchor, focus: action.focus });
      announce(selectionHint(...selectionRange(action)));
    } else if (action.type === "clear") {
      setSelection(null);
    } else {
      const { from, to } = action;
      const after = value.filter((_, i) => i < from || i > to);
      onChange(after);
      setSelection(action.next === null ? null : { anchor: action.next, focus: action.next });
      const removed = from === to ? `Quitado: ${labelOf(value[from])}` : `Quitados: ${to - from + 1}`;
      const next = action.next === null ? "" : `. ${chipHint(after[action.next])}`;
      announce(`${removed}${next}`);
    }
  }

  function onListKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const box = e.target as HTMLElement;
    if (!(box instanceof HTMLInputElement) || box.type !== "checkbox") return;
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const boxes = checkboxes();
    const index = boxes.indexOf(box);
    if (tree && !searching) {
      const group = box.dataset.treeGroup;
      const parent = box.dataset.treeParent;
      const move = treeKeyAction(
        e,
        group !== undefined
          ? { kind: "group", expanded: expanded.has(group) }
          : parent !== undefined
            ? { kind: "child" }
            : { kind: "item" }
      );
      if (move) {
        e.preventDefault();
        e.stopPropagation();
        if (move.type === "parent") {
          focusBox(boxes.find((b) => b.dataset.treeGroup === parent));
        } else if (group !== undefined) {
          setOpenGroup(group, move.type === "expand");
        }
        return;
      }
    }
    const action = listKeyAction(e, {
      index,
      count: boxes.length,
      hasSearch: searchRef.current !== null,
    });
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    if (action.type === "toggle") {
      listRefocus.current = index;
      box.click();
    } else if (action.type === "focus") {
      focusBox(boxes[action.index]);
    } else if (action.type === "search") {
      searchRef.current?.focus();
      const append = action.append;
      if (append !== undefined) {
        setQuery((q) => q + append);
        setSelection(null);
      }
    }
  }

  const isFirst = (o: MultiOption) =>
    firstPick?.kind === "option" && firstPick.option === o;

  const liveText = (where: "list" | "field") =>
    announcement && open === (where === "list") ? (
      <span key={announcement.id}>{announcement.text}</span>
    ) : null;

  return (
    <Popover
      modal
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setAnnouncement(null);
        if (!next) {
          setQuery("");
          setSelection(null);
          setSplitNote(null);
        }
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
            {value.map((v, i) => {
              const label = labelOf(v);
              return (
                <span
                  key={v}
                  title={label}
                  data-highlighted={i >= selLo && i <= selHi ? "" : undefined}
                  className="inline-flex max-w-full min-w-0 items-center gap-0.5 rounded-full bg-secondary py-0.5 pr-0.5 pl-2 text-xs font-medium text-secondary-foreground data-highlighted:ring-2 data-highlighted:ring-ring"
                >
                  <span className="truncate">{label}</span>
                  <button
                    type="button"
                    data-chip-remove
                    aria-label={`Quitar ${label}`}
                    onClick={(e) => {
                      if (document.activeElement === e.currentTarget) refocusAt.current = i;
                      setSelection(null);
                      removeChip(v);
                    }}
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
              ref={triggerRef}
              type="button"
              aria-label={ariaLabel}
              aria-describedby={summaryId}
              className="flex h-7 shrink-0 items-center rounded-sm outline-none"
            >
              <ChevronsUpDown className="size-4 opacity-50" />
            </button>
          </PopoverTrigger>
          <span id={summaryId} className="sr-only">
            {value.length === 0
              ? "Ninguno seleccionado"
              : `Seleccionados: ${value.map(labelOf).join(", ")}`}
          </span>
          <span aria-live="polite" className="sr-only">
            {liveText("field")}
          </span>
        </div>
      </PopoverAnchor>
      <PopoverContent
        align="start"
        className="w-(--radix-popover-trigger-width) min-w-64 p-1"
        onEscapeKeyDown={(e) => {
          // Escape first drops the chip selection; the next one closes the list.
          if (selection === null) return;
          e.preventDefault();
          setSelection(null);
        }}
        onInteractOutside={(e) => {
          if (fieldRef.current?.contains(e.target as Node)) e.preventDefault();
        }}
      >
        <span aria-live="polite" className="sr-only">
          {liveText("list")}
        </span>
        {options.length >= SEARCH_FROM && (
          <>
            <Input
              ref={searchRef}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                if (e.target.value) setSelection(null);
              }}
              onKeyDown={onSearchKeyDown}
              onBlur={() => setSelection(null)}
              placeholder="Buscar"
              aria-label="Buscar opciones"
              aria-describedby={pickHintId}
              className="mb-1 h-8"
              autoFocus
            />
            <span id={pickHintId} className="sr-only">
              Enter elige el primer resultado
            </span>
          </>
        )}
        {splitNote && (
          <p className="px-2 pb-1 text-xs text-muted-foreground">{splitNote.text}</p>
        )}
        <div ref={listRef} onKeyDown={onListKeyDown} className="max-h-64 overflow-y-auto">
          {missing.map((v) => (
            <Item key={v} label={labelOf(v)} checked onToggle={() => toggle(v)} />
          ))}
          {treeView && (
            <>
              {treeView.loose.map((o) => (
                <Item
                  key={o.value}
                  active={isFirst(o)}
                  label={o.label}
                  hint={o.hint}
                  checked={selected.has(o.value)}
                  onToggle={() => toggle(o.value)}
                />
              ))}
              {treeView.groups.map(({ group: g, kids }) => {
                const state = groupState(value, g.value, childValues(g));
                const open = searching || expanded.has(g.value);
                return (
                  <div key={g.value} role="group" aria-label={g.label}>
                    <GroupRow
                      group={g}
                      state={state}
                      open={open}
                      searching={searching}
                      active={firstPick?.kind === "group" && firstPick.group === g}
                      onToggle={() => toggleTreeGroup(g)}
                      onOpenChange={(next) => setOpenGroup(g.value, next)}
                    />
                    {open &&
                      kids.map((o) => (
                        <Item
                          key={o.value}
                          parent={g.value}
                          active={isFirst(o)}
                          label={o.label}
                          hint={o.hint}
                          checked={state === "checked" || selected.has(o.value)}
                          onToggle={() => toggleTreeChild(g, o.value)}
                        />
                      ))}
                  </div>
                );
              })}
            </>
          )}
          {!treeView && groups.map(({ group, items }, i) => (
            <div key={`${group ?? ""}-${i}`}>
              {group && (
                <p className="px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground">
                  {group}
                </p>
              )}
              {items.map((o) => (
                <Item
                  key={o.value}
                  active={isFirst(o)}
                  label={o.label}
                  hint={o.hint}
                  checked={selected.has(o.value)}
                  onToggle={() => toggle(o.value)}
                />
              ))}
            </div>
          ))}
          {(treeView
            ? treeView.loose.length === 0 && treeView.groups.length === 0
            : shown.length === 0) &&
            missing.length === 0 && (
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
  active,
  parent,
  onToggle,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  /** What Enter in the search box would pick. */
  active?: boolean;
  /** Tree mode: the group value of a child row. */
  parent?: string;
  onToggle: () => void;
}) {
  return (
    <label
      className={cn(
        "flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm hover:bg-accent hover:text-accent-foreground has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50",
        parent !== undefined && "pl-9",
        active && "bg-accent text-accent-foreground"
      )}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={onToggle}
        data-tree-parent={parent}
        className="size-4 focus-visible:outline-none"
      />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
}

/** A tree group: its chevron opens it, its checkbox picks it whole. */
function GroupRow({
  group,
  state,
  open,
  searching,
  active,
  onToggle,
  onOpenChange,
}: {
  group: TreeGroupView;
  state: "checked" | "mixed" | "unchecked";
  open: boolean;
  /** While searching every group with hits is open. */
  searching: boolean;
  active: boolean;
  onToggle: () => void;
  onOpenChange: (open: boolean) => void;
}) {
  const mixed = state === "mixed";
  return (
    <div
      className={cn(
        "flex items-center gap-1 rounded-sm pl-1 hover:bg-accent hover:text-accent-foreground",
        active && "bg-accent text-accent-foreground"
      )}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-label={`${open ? "Ocultar" : "Mostrar"} ${group.label}`}
        disabled={searching}
        onClick={() => onOpenChange(!open)}
        className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-50"
      >
        <ChevronRight className={cn("size-4 transition-transform", open && "rotate-90")} />
      </button>
      <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm py-1.5 pr-2 text-sm has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50">
        <input
          type="checkbox"
          ref={(el) => {
            if (el) el.indeterminate = mixed;
          }}
          checked={state === "checked"}
          aria-checked={mixed ? "mixed" : undefined}
          onChange={onToggle}
          data-tree-group={group.value}
          className="size-4 focus-visible:outline-none"
        />
        <span className="min-w-0 flex-1 truncate font-medium">{group.label}</span>
        <span className="text-xs text-muted-foreground">{group.children.length}</span>
      </label>
    </div>
  );
}
