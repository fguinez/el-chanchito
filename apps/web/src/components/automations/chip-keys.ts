// Keyboard over MultiSelect chips while focus stays in the search box.

/** Selected chips: the inclusive range between anchor and focus. */
export interface ChipSelection {
  anchor: number;
  focus: number;
}

export type ChipKeyAction =
  | ({ type: "select" } & ChipSelection)
  /** Remove chips from..to; `next` is the chip to highlight after (null: none left). */
  | { type: "remove"; from: number; to: number; next: number | null }
  | { type: "clear" }
  | null;

export interface ChipKey {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  /** Auto-repeat from a held key. */
  repeat?: boolean;
}

export function selectionRange({ anchor, focus }: ChipSelection): [number, number] {
  return [Math.min(anchor, focus), Math.max(anchor, focus)];
}

const single = (index: number): ChipKeyAction => ({ type: "select", anchor: index, focus: index });

export function chipKeyAction(
  event: ChipKey,
  state: { query: string; count: number; selection: ChipSelection | null }
): ChipKeyAction {
  const { key, shiftKey } = event;
  const { query, count, selection } = state;
  const chips = query === "" && count > 0;

  if ((event.ctrlKey || event.metaKey) && !event.altKey && key.toLowerCase() === "a") {
    return chips ? { type: "select", anchor: 0, focus: count - 1 } : null;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return null;

  if (selection === null) {
    // A held Backspace that just emptied the query must not run into the chips.
    if (event.repeat || !chips) return null;
    if (key === "ArrowLeft" || (key === "Backspace" && !shiftKey)) return single(count - 1);
    return null;
  }

  const [lo, hi] = selectionRange(selection);
  if (shiftKey && (key === "ArrowLeft" || key === "ArrowRight")) {
    const step = key === "ArrowLeft" ? -1 : 1;
    const focus = Math.min(count - 1, Math.max(0, selection.focus + step));
    return { type: "select", anchor: selection.anchor, focus };
  }

  switch (key) {
    case "ArrowLeft":
      return single(Math.max(0, lo - 1));
    case "ArrowRight":
      return hi >= count - 1 ? { type: "clear" } : single(hi + 1);
    case "Backspace":
    case "Delete": {
      if (event.repeat) return null;
      const left = count - (hi - lo + 1);
      return { type: "remove", from: lo, to: hi, next: left === 0 ? null : Math.min(lo, left - 1) };
    }
    case "Escape":
      return { type: "clear" };
  }
  // A printable character goes back to typing.
  return key.length === 1 ? { type: "clear" } : null;
}
