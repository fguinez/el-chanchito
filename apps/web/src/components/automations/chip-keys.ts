// Keyboard over MultiSelect chips while focus stays in the search box.

export type ChipKeyAction =
  | { type: "highlight"; index: number }
  /** `next` is the chip to highlight once `index` is gone (null: none left). */
  | { type: "remove"; index: number; next: number | null }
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

export function chipKeyAction(
  event: ChipKey,
  state: { query: string; count: number; highlighted: number | null }
): ChipKeyAction {
  const { key } = event;
  const { query, count, highlighted } = state;
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  // Shift only passes with a printable character, which still clears the highlight.
  if (event.shiftKey && key.length !== 1) return null;

  if (highlighted === null) {
    // A held Backspace that just emptied the query must not run into the chips.
    if (event.repeat) return null;
    if (query === "" && count > 0 && (key === "ArrowLeft" || key === "Backspace")) {
      return { type: "highlight", index: count - 1 };
    }
    return null;
  }

  switch (key) {
    case "ArrowLeft":
      return { type: "highlight", index: Math.max(0, highlighted - 1) };
    case "ArrowRight":
      return highlighted >= count - 1
        ? { type: "clear" }
        : { type: "highlight", index: highlighted + 1 };
    case "Backspace":
    case "Delete":
      if (event.repeat) return null;
      return {
        type: "remove",
        index: highlighted,
        next: count <= 1 ? null : Math.min(highlighted, count - 2),
      };
    case "Escape":
      return { type: "clear" };
  }
  // A printable character goes back to typing.
  return key.length === 1 ? { type: "clear" } : null;
}
