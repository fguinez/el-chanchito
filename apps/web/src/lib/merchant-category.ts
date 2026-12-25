// Merchant category codes (ISO 18245 MCC, V055) and their rubro groups (V058).

import { z } from "zod";

/** An ISO 18245 merchant category code: exactly four digits (V055). */
export const MCC_PATTERN = /^\d{4}$/;

/** A merchant category code as a body sends it, trimmed. Whether it is known
 *  (merchant_category_code_is_known, V060) is the database's to answer. */
export const merchantCategoryCodeSchema = z
  .string()
  .trim()
  .regex(MCC_PATTERN, { error: "Expected a 4-digit merchant category code" });

/** "Restaurantes (MCC 5812)", or "MCC 5812" when the code has no label. */
export function merchantCategoryText(code: string, label: string | null | undefined): string {
  return label ? `${label} (MCC ${code})` : `MCC ${code}`;
}

/** A standard rubro group (V058): fixed reference data. */
export interface MerchantCategoryGroup {
  slug: string;
  name: string;
  color: string;
  /** A lucide icon name, rendered by CategoryIcon; null for none. */
  icon: string | null;
  sortOrder: number;
}

/** A labelled merchant category code and its rubro group. */
export interface MerchantCategory {
  code: string;
  label: string;
  groupSlug: string;
}

/** The body of GET /api/merchant-categories. */
export interface MerchantCategoryCatalog {
  /** Ordered by sortOrder. */
  groups: MerchantCategoryGroup[];
  /** Ordered by code. */
  codes: MerchantCategory[];
}

/** A rubro group with its codes, for a picker grouped by group. */
export interface MerchantCategoryGroupOptions {
  group: MerchantCategoryGroup;
  /** Sorted by label, Spanish collation. */
  codes: MerchantCategory[];
}

/** The catalog's codes under their groups, in group order; a group with no
 *  codes is left out. */
export function groupMerchantCategories(
  catalog: MerchantCategoryCatalog
): MerchantCategoryGroupOptions[] {
  return catalog.groups
    .map((group) => ({
      group,
      codes: catalog.codes
        .filter((c) => c.groupSlug === group.slug)
        .sort((a, b) => a.label.localeCompare(b.label, "es") || a.code.localeCompare(b.code)),
    }))
    .filter((g) => g.codes.length > 0);
}

/** A rubro condition value (V059): a 4-digit code, or a whole group stored
 *  as "group:<slug>" so it follows codes added to the group later. */
export const MCC_GROUP_PREFIX = "group:";
/** merchant_category_groups.slug's CHECK (V058). */
export const MCC_GROUP_TOKEN_PATTERN = /^group:[a-z0-9]+(-[a-z0-9]+)*$/;

export function groupToken(slug: string): string {
  return `${MCC_GROUP_PREFIX}${slug}`;
}

/** The slug of a group token, or null for a code. */
export function groupSlugOf(value: string): string | null {
  return value.startsWith(MCC_GROUP_PREFIX) ? value.slice(MCC_GROUP_PREFIX.length) : null;
}

/** "Restaurantes y delivery (todo el grupo)": a whole group picked. */
export function wholeGroupText(name: string): string {
  return `${name} (todo el grupo)`;
}

/** The fallbacks of merchant_category_group() for codes without a row. */
const BRAND_RANGE = { from: "3000", to: "3999", group: "viajes" } as const;
const DEFAULT_GROUP = "otros";

/** The rubro group slug of a 4-digit code, as merchant_category_group() (V058)
 *  resolves it: its listed group, else viajes for 3000-3999, else otros; null
 *  for anything that is not four digits. `listed` maps code -> group slug. */
export function merchantCategoryGroupOf(
  code: string,
  listed: ReadonlyMap<string, string>
): string | null {
  const own = listed.get(code);
  if (own !== undefined) return own;
  if (!/^\d{4}$/.test(code)) return null;
  const { from, to, group } = BRAND_RANGE;
  return code >= from && code <= to ? group : DEFAULT_GROUP;
}

/** The network ranges merchant_category_label() (V055) names as one. */
const LABEL_RANGES = [
  { from: "3000", to: "3350", label: "Aerolíneas" },
  { from: "3351", to: "3500", label: "Arriendo de autos" },
  { from: "3501", to: "3999", label: "Hoteles y alojamiento" },
] as const;

/** The Spanish label of a code, as merchant_category_label() resolves it: its
 *  listed one, else its network range's, else null. */
export function merchantCategoryLabelOf(
  code: string,
  listed: readonly MerchantCategory[]
): string | null {
  return (
    listed.find((c) => c.code === code)?.label ??
    LABEL_RANGES.find((r) => code >= r.from && code <= r.to)?.label ??
    null
  );
}

/** The note after a picked group is split into its listed codes: besides
 *  codes added later, the codes the group only takes by fallback (the brand
 *  range, or every unlisted code) stop matching too. */
export function rubroSplitNote(slug: string, name: string): string {
  const lost =
    slug === BRAND_RANGE.group
      ? `ni los MCC ${BRAND_RANGE.from}-${BRAND_RANGE.to} de aerolíneas, arriendo de autos y hoteles`
      : slug === DEFAULT_GROUP
        ? "ni los códigos que no están en la lista"
        : null;
  return `${name} ya no es el grupo completo: no incluirá códigos nuevos${lost ? ` ${lost}` : ""}.`;
}
