// Shared pieces of the Automatizaciones page: the builder's options (GET
// /api/automations/options), the summary lookups and small fetch helpers.

import { categoryPath, type TreeCategory } from "@/lib/category-tree";
import type { SummaryLookups } from "@/lib/automations";
import { apiIssues, type FormIssue } from "@/lib/automations/form";

export interface AutomationOptions {
  products: {
    id: string;
    name: string;
    kind: string;
    currency: string;
    isActive: boolean;
    institutionSlug: string;
    institutionName: string;
  }[];
  institutions: { slug: string; name: string }[];
  currencies: string[];
  locations: { countries: string[]; cities: string[] };
}

export const EMPTY_OPTIONS: AutomationOptions = {
  products: [],
  institutions: [],
  currencies: [],
  locations: { countries: [], cities: [] },
};

/** Names for the ids a summary shows; categories by their full path. */
export function summaryLookups(
  categories: readonly TreeCategory[],
  options: AutomationOptions
): SummaryLookups {
  const categoriesById = new Map(categories.map((c) => [c.id, c]));
  const productsById = new Map(options.products.map((p) => [p.id, p]));
  const institutionsBySlug = new Map(options.institutions.map((i) => [i.slug, i.name]));
  return {
    categoryName: (id) => {
      const category = categoriesById.get(id);
      return category ? categoryPath(category, categoriesById) : undefined;
    },
    productName: (id) => {
      const product = productsById.get(id);
      return product ? `${product.name} (${product.institutionName})` : undefined;
    },
    institutionName: (slug) => institutionsBySlug.get(slug),
  };
}

/** The issues of a failed response: a 400's `{ error, field, issues }`, or
 *  `fallback` for anything else. */
export async function responseIssues(res: Response, fallback: string): Promise<FormIssue[]> {
  if (res.status === 400) {
    try {
      const issues = apiIssues(await res.json());
      if (issues.length > 0) return issues;
    } catch {
      // Not JSON: use the fallback.
    }
  }
  if (res.status === 404) return [{ path: "", message: "La automatización ya no existe" }];
  return [{ path: "", message: fallback }];
}

export { plural } from "@/components/categories/shared";
