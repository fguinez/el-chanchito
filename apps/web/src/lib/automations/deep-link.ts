// Links that open the automation editor prefilled, e.g. the transaction
// panel's "Crear alias para esta descripción":
//   /automations?new=alias&description=<raw scraped text>
//   /automations?new=category&description=...&categoryId=<uuid>
// plus the redirect of the retired /aliases page onto them.

import { AUTOMATION_PRESETS, DESCRIPTION_OPS, type AutomationPreset, type DescriptionOp } from "./schema";
import { presetForm, type AutomationForm } from "./form";

/** The query keys a deep link uses; the page drops them once read. */
export const DEEP_LINK_KEYS = ["new", "description", "categoryId", "op"] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isPreset(value: string | null): value is AutomationPreset {
  return (AUTOMATION_PRESETS as readonly string[]).includes(value ?? "");
}

function isDescriptionOp(value: string | null): value is DescriptionOp {
  return (DESCRIPTION_OPS as readonly string[]).includes(value ?? "");
}

/** The form a `?new=<preset>` link opens, or null when there is none. The
 *  description is kept exactly as given (aliases key on the raw text). */
export function formFromDeepLink(params: URLSearchParams): AutomationForm | null {
  const preset = params.get("new");
  if (!isPreset(preset)) return null;
  const op = params.get("op");
  const categoryId = params.get("categoryId");
  return presetForm(preset, {
    description: params.get("description") ?? "",
    categoryId: categoryId && UUID_RE.test(categoryId) ? categoryId.toLowerCase() : undefined,
    op: isDescriptionOp(op) ? op : undefined,
  });
}

/** Where the retired `/aliases?matchDescription=X&matchType=T` lands: the
 *  alias editor prefilled with X, or the plain list. */
export function aliasesRedirectPath(
  query: Record<string, string | string[] | undefined>
): string {
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const description = first(query.matchDescription);
  if (!description) return "/automations";
  const params = new URLSearchParams({ new: "alias", description });
  const matchType = first(query.matchType);
  if (matchType === "contains") params.set("op", "contains");
  return `/automations?${params.toString()}`;
}
