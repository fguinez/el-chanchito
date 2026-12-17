// Keyboard over the MultiSelect option list: the search box and the checkboxes.

import type { ChipKey } from "./chip-keys";

export type SearchKeyAction =
  /** Toggle the first shown option and clear the query. */
  | { type: "pick" }
  /** Move focus to the first checkbox. */
  | { type: "list" }
  /** Swallow the key (an Enter with nothing to pick must not submit). */
  | { type: "none" }
  | null;

export type ListKeyAction =
  | { type: "toggle" }
  | { type: "focus"; index: number }
  /** Back to the search box, typing `append` if given. */
  | { type: "search"; append?: string }
  | { type: "none" }
  | null;

const modified = (e: ChipKey) => Boolean(e.ctrlKey || e.metaKey || e.altKey);

/** Runs after chipKeyAction returned null. */
export function searchKeyAction(
  event: ChipKey,
  state: { query: string; results: number; items: number }
): SearchKeyAction {
  if (modified(event) || event.shiftKey) return null;
  if (event.key === "Enter") {
    if (event.repeat) return { type: "none" };
    return state.query.trim() !== "" && state.results > 0 ? { type: "pick" } : { type: "none" };
  }
  if (event.key === "ArrowDown") return state.items > 0 ? { type: "list" } : null;
  return null;
}

/** A key on the checkbox at `index` of `count`. */
export function listKeyAction(
  event: ChipKey,
  state: { index: number; count: number; hasSearch: boolean }
): ListKeyAction {
  const { key } = event;
  const { index, count, hasSearch } = state;
  if (modified(event)) return null;

  if (key === "Enter") {
    if (event.shiftKey) return null;
    return event.repeat ? { type: "none" } : { type: "toggle" };
  }
  if (key === "Backspace" && !event.shiftKey) return hasSearch ? { type: "search" } : null;
  // Space toggles natively.
  if (key.length === 1 && key !== " ") return hasSearch ? { type: "search", append: key } : null;
  if (event.shiftKey) return null;

  switch (key) {
    case "ArrowDown":
      return { type: "focus", index: Math.min(count - 1, index + 1) };
    case "ArrowUp":
      if (index === 0) return hasSearch ? { type: "search" } : { type: "focus", index: 0 };
      return { type: "focus", index: index - 1 };
    case "Home":
      return { type: "focus", index: 0 };
    case "End":
      return { type: "focus", index: count - 1 };
  }
  return null;
}

export type TreeKeyAction =
  | { type: "expand" }
  | { type: "collapse" }
  /** Focus the group row of this child. */
  | { type: "parent" }
  | null;

/** Left and Right on a tree row, before listKeyAction: they open and close a
 *  group, and Left on a child goes up to its group. */
export function treeKeyAction(
  event: ChipKey,
  row: { kind: "group"; expanded: boolean } | { kind: "child" } | { kind: "item" }
): TreeKeyAction {
  if (modified(event) || event.shiftKey) return null;
  if (row.kind === "group") {
    if (event.key === "ArrowRight" && !row.expanded) return { type: "expand" };
    if (event.key === "ArrowLeft" && row.expanded) return { type: "collapse" };
    return null;
  }
  if (row.kind === "child" && event.key === "ArrowLeft") return { type: "parent" };
  return null;
}
