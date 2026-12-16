// Merchant category codes (ISO 18245 MCC, V055): how the dashboard shows one.

/** "Restaurantes (MCC 5812)", or "MCC 5812" when the code has no label. */
export function merchantCategoryText(code: string, label: string | null | undefined): string {
  return label ? `${label} (MCC ${code})` : `MCC ${code}`;
}

/** One entry of GET /api/merchant-categories. */
export interface MerchantCategory {
  code: string;
  label: string;
}
