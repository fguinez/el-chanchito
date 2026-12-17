// Request validation for the categories API. Pure (no db, no next imports) so
// it unit-tests in isolation and the UI can share the icon list and limits.
// Every failure already carries the HTTP shape the routes return
// (`{ error, field? }` with status 400).
// Categorizing by rule is an automation now (V052, lib/automations).

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const CATEGORY_NAME_MAX_LENGTH = 50;

/** The color new categories start with (the seeded "Otros" color); also what
 *  a category without a color of its own shows. */
export const DEFAULT_CATEGORY_COLOR = "#94a3b8";

/** The constraint name V046's one-level trigger raises with, and the 400 a
 *  write that loses a race against it gets. */
export const CATEGORY_ONE_LEVEL_CONSTRAINT = "chk_categories_one_level";
export const CATEGORY_ONE_LEVEL_CLASH = {
  error: "Las subcategorías tienen un solo nivel",
  field: "parentId",
};

/** V001's foreign key on `categories.parent_id`, and the 400 a write gets
 *  when its parent is missing (checked up front, or deleted meanwhile). */
export const CATEGORY_PARENT_FK = "categories_parent_id_fkey";
export const CATEGORY_PARENT_MISSING = {
  error: "La categoría padre no existe",
  field: "parentId",
};

/** Icons a category may use: kebab-case lucide names, the first eight being
 *  the V007 seeds; the rubro groups (V058) use names from this list too. The
 *  UI maps each name to its lucide component. */
export const CATEGORY_ICON_NAMES = [
  "shopping-cart",
  "car",
  "utensils",
  "gamepad-2",
  "heart-pulse",
  "settings",
  "arrow-left-right",
  "circle",
  "house",
  "zap",
  "wifi",
  "smartphone",
  "fuel",
  "plane",
  "coffee",
  "shirt",
  "pill",
  "graduation-cap",
  "gift",
  "paw-print",
  "piggy-bank",
  "receipt",
  "briefcase",
  "monitor-play",
  "landmark",
  "dices",
] as const;

export type CategoryIconName = (typeof CATEGORY_ICON_NAMES)[number];

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/;

/** A category write, validated and normalized. */
export type NormalizedCategoryInput = {
  name: string;
  color: string | null;
  icon: CategoryIconName | null;
  /** The top-level category this one is a subcategory of (V046); null for a
   *  top-level category. */
  parentId: string | null;
};

export type ValidationFailure = {
  ok: false;
  status: 400;
  error: string;
  field?: string;
};

export type ValidationResult<T> = { ok: true; value: T } | ValidationFailure;

function fail(error: string, field?: string): ValidationFailure {
  return { ok: false, status: 400, error, field };
}

export { failureBody } from "@/lib/api/validation";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

function normalizeName(raw: unknown): ValidationResult<string> {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (name === "" || name.length > CATEGORY_NAME_MAX_LENGTH) {
    return fail(
      `Field 'name' must be a string of 1 to ${CATEGORY_NAME_MAX_LENGTH} characters`,
      "name"
    );
  }
  return { ok: true, value: name };
}

function normalizeColor(raw: unknown): ValidationResult<string | null> {
  if (raw === null) return { ok: true, value: null };
  const color = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!HEX_COLOR_RE.test(color)) {
    return fail("Field 'color' must be a #rrggbb hex color or null", "color");
  }
  return { ok: true, value: color };
}

function normalizeIcon(raw: unknown): ValidationResult<CategoryIconName | null> {
  if (raw === null) return { ok: true, value: null };
  if (
    typeof raw !== "string" ||
    !(CATEGORY_ICON_NAMES as readonly string[]).includes(raw)
  ) {
    return fail("Field 'icon' must be one of the supported icons or null", "icon");
  }
  return { ok: true, value: raw as CategoryIconName };
}

/**
 * Validate and normalize a category write. Create mode (default) requires
 * `name` and defaults `color`, `icon` and `parentId` to null. Whether the
 * parent exists and may hold subcategories is checked by the route
 * (checkParentPlacement). `{ partial: true }`
 * validates only the fields present, for PATCH, and rejects a body with none.
 */
export function validateCategoryInput(
  body: unknown
): ValidationResult<NormalizedCategoryInput>;
export function validateCategoryInput(
  body: unknown,
  opts: { partial: true }
): ValidationResult<Partial<NormalizedCategoryInput>>;
export function validateCategoryInput(
  body: unknown,
  opts?: { partial?: boolean }
): ValidationResult<Partial<NormalizedCategoryInput>> {
  const partial = opts?.partial === true;
  if (!isPlainObject(body)) {
    return fail("Request body must be a JSON object");
  }
  const out: Partial<NormalizedCategoryInput> = {};

  if (body.name !== undefined || !partial) {
    if (body.name === undefined) {
      return fail("Field 'name' is required", "name");
    }
    const name = normalizeName(body.name);
    if (!name.ok) return name;
    out.name = name.value;
  }

  if (body.color !== undefined) {
    const color = normalizeColor(body.color);
    if (!color.ok) return color;
    out.color = color.value;
  } else if (!partial) {
    out.color = null;
  }

  if (body.icon !== undefined) {
    const icon = normalizeIcon(body.icon);
    if (!icon.ok) return icon;
    out.icon = icon.value;
  } else if (!partial) {
    out.icon = null;
  }

  if (body.parentId !== undefined) {
    const parentId = body.parentId;
    if (parentId !== null && !isUuid(parentId)) {
      return fail("Field 'parentId' must be a UUID or null", "parentId");
    }
    out.parentId = parentId === null ? null : parentId.toLowerCase();
  } else if (!partial) {
    out.parentId = null;
  }

  if (partial && Object.keys(out).length === 0) {
    return fail(
      "Request body must include at least one of: name, color, icon, parentId"
    );
  }
  return { ok: true, value: out };
}

/**
 * Whether a category may sit under `parent` (V046 keeps the tree one level
 * deep; the database trigger enforces the same rules). `id` is the category
 * being written (undefined on create), `parent` the row `parentId` names
 * (undefined when no such category exists), and `hasChildren` whether the
 * category already has subcategories. Messages are Spanish because the
 * dialog shows a 400's `error` as is.
 */
export function checkParentPlacement({
  id,
  parentId,
  parent,
  hasChildren,
}: {
  id?: string;
  parentId: string;
  parent: { id: string; parentId: string | null } | undefined;
  hasChildren: boolean;
}): ValidationResult<string> {
  if (id !== undefined && id.toLowerCase() === parentId.toLowerCase()) {
    return fail("Una categoría no puede ser su propia categoría padre", "parentId");
  }
  if (!parent) {
    return fail(CATEGORY_PARENT_MISSING.error, CATEGORY_PARENT_MISSING.field);
  }
  if (parent.parentId !== null) {
    return fail(
      "La categoría padre no puede ser una subcategoría",
      "parentId"
    );
  }
  if (hasChildren) {
    return fail(
      "Una categoría con subcategorías no puede ser subcategoría",
      "parentId"
    );
  }
  return { ok: true, value: parentId };
}
