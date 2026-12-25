"use client";

// Small shared data hooks and a product <select>, used by the Gastos manual
// form and the transaction edit form: the categories list (for recategorizing)
// and the active products grouped by institution (for choosing a product).

import { useMemo } from "react";
import { SELECT_CLASS } from "@/components/ui/native-select";
import { isListOf } from "@/lib/api-json";
import { useApiData } from "@/lib/use-api-data";

export interface CategoryOption {
  id: string;
  name: string;
  /** The top-level category a subcategory belongs to (V046). */
  parentId: string | null;
  color: string | null;
}

const NO_CATEGORIES: CategoryOption[] = [];

/** Every category, for a recategorize picker (CategoryPicker). Empty while
 *  loading and when the load failed (`error`). */
export function useCategories() {
  const { data, ...load } = useApiData<CategoryOption[]>(
    "/api/categories",
    (body) => isListOf(body, (c) => typeof c.name === "string")
  );
  return { categories: data ?? NO_CATEGORIES, ...load };
}

export interface PickerProduct {
  id: string;
  name: string;
  currency: string;
}
export interface PickerInstitution {
  slug: string;
  name: string;
  products: PickerProduct[];
}
interface InstitutionsResponse {
  institutions: {
    slug: string;
    name: string;
    products: {
      id: string;
      name: string;
      currency: string;
      isActive: boolean;
    }[];
  }[];
}

/** Active products grouped by institution (narrow them with onlyCurrency).
 *  Empty while loading and when the load failed (`error`). */
export function useActiveProducts() {
  const { data, ...load } = useApiData<InstitutionsResponse>(
    "/api/institutions",
    (body) => isListOf(body.institutions, (inst) => Array.isArray(inst.products))
  );
  const institutions = useMemo<PickerInstitution[]>(
    () =>
      (data?.institutions ?? [])
        .map((inst) => ({
          slug: inst.slug,
          name: inst.name,
          products: inst.products
            .filter((p) => p.isActive)
            .map((p) => ({ id: p.id, name: p.name, currency: p.currency })),
        }))
        .filter((inst) => inst.products.length > 0),
    [data]
  );
  return { institutions, ...load };
}

/** `institutions` narrowed to one currency's products, dropping emptied ones. */
export function onlyCurrency(
  institutions: PickerInstitution[],
  currency: string
): PickerInstitution[] {
  return institutions
    .map((inst) => ({
      ...inst,
      products: inst.products.filter((p) => p.currency === currency),
    }))
    .filter((inst) => inst.products.length > 0);
}

/** A native product <select>, styled like the Input primitive. */
export function ProductSelect({
  value,
  onChange,
  institutions,
  emptyLabel = "Sin producto",
  unlistedLabel = "Producto sin cargar",
  id,
}: {
  value: string;
  onChange: (id: string) => void;
  institutions: PickerInstitution[];
  emptyLabel?: string;
  /** Names a `value` the list lacks: not loaded, or no longer active. */
  unlistedLabel?: string;
  id?: string;
}) {
  const listed = institutions.some((inst) =>
    inst.products.some((p) => p.id === value)
  );
  return (
    <select
      id={id}
      className={SELECT_CLASS}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    >
      <option value="">{emptyLabel}</option>
      {/* Without it the select would read as having no product. */}
      {value !== "" && !listed && (
        <option value={value}>{unlistedLabel}</option>
      )}
      {institutions.map((inst) => (
        <optgroup key={inst.slug} label={inst.name}>
          {inst.products.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}
