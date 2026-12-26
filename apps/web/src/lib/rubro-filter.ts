// The `rubro` filter of Gastos and of the transaction and spend APIs: a
// comma-separated list of rubro group slugs (which take in all their codes),
// 4-digit merchant category codes and NO_RUBRO_PARAM. A row matching any of
// them stays.

import { NO_RUBRO_NAME, UNCATEGORIZED_PARAM } from "@/lib/category-spend";
import {
  MCC_PATTERN,
  merchantCategoryText,
  type MerchantCategoryCatalog,
} from "@/lib/merchant-category";

/** Selects the rows without an effective rubro ("Sin rubro"). */
export const NO_RUBRO_PARAM = UNCATEGORIZED_PARAM;

/** A 4-digit code, or a slug (NO_RUBRO_PARAM reads as one). */
export const RUBRO_VALUE_PATTERN = /^(\d{4}|(?!\d+$)[a-z0-9]+(-[a-z0-9]+)*)$/;

/** The distinct values of a `rubro` query param, valid or not. */
export function splitRubroParam(param: string): string[] {
  return [...new Set(param.split(",").map((v) => v.trim().toLowerCase()))];
}

/** A filter's values by what they select. */
export function rubroFilterParts(values: readonly string[]): {
  none: boolean;
  codes: string[];
  groups: string[];
} {
  return {
    none: values.includes(NO_RUBRO_PARAM),
    codes: values.filter((v) => MCC_PATTERN.test(v)),
    groups: values.filter((v) => v !== NO_RUBRO_PARAM && !MCC_PATTERN.test(v)),
  };
}

/** What a filter chip says: the one value's name, or how many there are. */
export function rubroFilterText(
  values: readonly string[],
  catalog: MerchantCategoryCatalog | null
): string {
  if (values.length !== 1) return `${values.length} seleccionados`;
  const [value] = values;
  if (value === NO_RUBRO_PARAM) return NO_RUBRO_NAME;
  if (MCC_PATTERN.test(value)) {
    return merchantCategoryText(value, catalog?.codes.find((c) => c.code === value)?.label);
  }
  return catalog?.groups.find((g) => g.slug === value)?.name ?? value;
}
