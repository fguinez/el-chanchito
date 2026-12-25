"use client";

import { useMemo } from "react";
import {
  groupSlugOf,
  groupToken,
  merchantCategoryGroupOf,
  rubroSplitNote,
  wholeGroupText,
  type MerchantCategoryCatalog,
} from "@/lib/merchant-category";
import type { MultiOption, MultiTree } from "./MultiSelect";

/** The rubro taxonomy as a tree MultiSelect takes it: the groups and their
 *  labelled codes ("5812 · Restaurantes"), a whole group being its token. */
export function useRubroTree({ codes, groups }: MerchantCategoryCatalog): {
  tree: MultiTree;
  choices: MultiOption[];
  /** The listed codes' group slugs. */
  groupOf: ReadonlyMap<string, string>;
} {
  const groupOf = useMemo(
    () => new Map(codes.map((m) => [m.code, m.groupSlug])),
    [codes]
  );
  const tree = useMemo(
    (): MultiTree => ({
      groups: groups.map((g) => ({
        value: groupToken(g.slug),
        label: g.name,
        chip: wholeGroupText(g.name),
        // Hand codes the group reaches through a fallback (viajes, otros).
        covers: (v) => merchantCategoryGroupOf(v, groupOf) === g.slug,
      })),
      splitNote: (g) => rubroSplitNote(groupSlugOf(g.value) ?? "", g.label),
    }),
    [groups, groupOf]
  );
  const choices = useMemo((): MultiOption[] => {
    const names = new Map(groups.map((g) => [g.slug, g.name]));
    const rank = new Map(groups.map((g, i) => [g.slug, i]));
    const byGroup = [...codes].sort(
      (a, b) =>
        (rank.get(a.groupSlug) ?? rank.size) - (rank.get(b.groupSlug) ?? rank.size) ||
        a.code.localeCompare(b.code)
    );
    return byGroup.map((m) => ({
      value: m.code,
      label: `${m.code} · ${m.label}`,
      group: names.get(m.groupSlug),
    }));
  }, [codes, groups]);
  return { tree, choices, groupOf };
}
