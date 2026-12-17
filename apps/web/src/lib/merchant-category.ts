// Merchant category codes (ISO 18245 MCC, V055) and their rubro groups (V058).

import { z } from "zod";

/** An ISO 18245 merchant category code: exactly four digits (V055). */
export const MCC_PATTERN = /^\d{4}$/;

/** A merchant category code as a body sends it, trimmed. Whether it is known
 *  (merchant_category_code_is_known, V059) is the database's to answer. */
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
