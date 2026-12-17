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
