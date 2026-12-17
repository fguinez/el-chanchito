// Merchant category codes (ISO 18245 MCC, V055) and their rubro groups (V058).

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
  return code >= "3000" && code <= "3999" ? "viajes" : "otros";
}
