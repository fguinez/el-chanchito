// Selection rules of the MultiSelect tree mode: a group is one stored value
// (its token) that stands for all its children, now and later, so its
// children are never stored next to it.

export type GroupState = "checked" | "mixed" | "unchecked";

/** Checked when the group itself is picked; mixed when only some (or all,
 *  one by one) of its children are. */
export function groupState(
  value: readonly string[],
  group: string,
  children: readonly string[]
): GroupState {
  if (value.includes(group)) return "checked";
  return children.some((c) => value.includes(c)) ? "mixed" : "unchecked";
}

/** Unchecks a picked group; otherwise picks it in place of its children and
 *  of any other value it `covers` (e.g. a fallback-matched hand code). */
export function toggleGroup(
  value: readonly string[],
  group: string,
  children: readonly string[],
  covers?: (value: string) => boolean
): string[] {
  if (value.includes(group)) return value.filter((v) => v !== group);
  const own = new Set(children);
  return [...value.filter((v) => !own.has(v) && !covers?.(v)), group];
}

/** Toggles one child. Unchecking a child of a picked group replaces the
 *  group, where it stood, with its other children (`split`: the selection
 *  stops following the group). Picking every child one by one keeps them as
 *  children: becoming the group would also pick children added later. */
export function toggleChild(
  value: readonly string[],
  group: string,
  children: readonly string[],
  child: string
): { values: string[]; split: boolean } {
  const at = value.indexOf(group);
  if (at >= 0) {
    const rest = children.filter((c) => c !== child && !value.includes(c));
    const values = [...value.slice(0, at), ...rest, ...value.slice(at + 1)];
    // The child may also be stored beside the token; unticking drops it too.
    return { values: values.filter((v) => v !== child), split: true };
  }
  const values = value.includes(child) ? value.filter((v) => v !== child) : [...value, child];
  return { values, split: false };
}
