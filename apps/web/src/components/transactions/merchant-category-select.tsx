"use client";

// A native <select> over the fixed rubro list (GET /api/merchant-categories),
// one <optgroup> per rubro group. Used by the automation action "Asignar
// rubro" and the transaction panel's manual assignment.

import { useMemo } from "react";
import { SELECT_CLASS } from "@/components/ui/native-select";
import {
  groupMerchantCategories,
  type MerchantCategoryCatalog,
} from "@/lib/merchant-category";
import { cn } from "@/lib/utils";

export function MerchantCategorySelect({
  catalog,
  value,
  onChange,
  placeholder = "Elige un rubro",
  id,
  invalid,
  disabled,
  describedBy,
  "aria-label": ariaLabel,
  className,
}: {
  catalog: MerchantCategoryCatalog;
  /** The chosen code, "" for none. */
  value: string;
  onChange: (code: string) => void;
  placeholder?: string;
  id?: string;
  invalid?: boolean;
  disabled?: boolean;
  describedBy?: string;
  "aria-label"?: string;
  className?: string;
}) {
  const groups = useMemo(() => groupMerchantCategories(catalog), [catalog]);
  // A stored code the list lacks (a 3000-3999 brand code) still shows.
  const unlisted = value !== "" && !catalog.codes.some((c) => c.code === value);
  return (
    <select
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      aria-label={ariaLabel}
      aria-invalid={invalid || undefined}
      aria-describedby={describedBy}
      disabled={disabled}
      className={cn(SELECT_CLASS, className)}
    >
      <option value="" disabled>
        {placeholder}
      </option>
      {unlisted && <option value={value}>MCC {value}</option>}
      {groups.map(({ group, codes }) => (
        <optgroup key={group.slug} label={group.name}>
          {codes.map((c) => (
            <option key={c.code} value={c.code}>
              {c.label} ({c.code})
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}
