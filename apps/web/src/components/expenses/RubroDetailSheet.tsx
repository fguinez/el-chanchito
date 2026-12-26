"use client";

// Side panel with one rubro's spending, open while the URL carries
// `?rubro=<group slug|code|none>`: the category panel (see
// components/categories/CategoryDetailSheet) scoped to a rubro. A group splits
// by code, each opening its own panel; a code has a "Grupo › Código"
// breadcrumb back. Rubros are fixed reference data, so nothing here edits them.

import {
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { SpendDetail, SpendDetailSheet } from "@/components/categories/CategoryDetailSheet";
import {
  NO_RUBRO_NAME,
  RUBRO_PARAM,
  UNCATEGORIZED_COLOR,
  UNCATEGORIZED_PARAM,
} from "@/lib/category-spend";
import {
  MCC_PATTERN,
  merchantCategoryLabelOf,
  merchantCategoryText,
  type MerchantCategoryCatalog,
} from "@/lib/merchant-category";

export function RubroDetailSheet({
  catalog,
  catalogError,
  groupOfCode,
  refreshKey,
}: {
  /** Null while it loads. */
  catalog: MerchantCategoryCatalog | null;
  catalogError: boolean;
  groupOfCode: (code: string) => string | null;
  /** Bumped after a transaction edit, so the panel's figures refetch. */
  refreshKey: number;
}) {
  return (
    <SpendDetailSheet paramName={RUBRO_PARAM}>
      {(param, rowProps) => {
        const shared = { dimension: "rubro", refreshKey, rowProps } as const;
        const key = param.toLowerCase();
        if (key === UNCATEGORIZED_PARAM) {
          return (
            <SpendDetail
              {...shared}
              subjectKey={null}
              name={NO_RUBRO_NAME}
              color={UNCATEGORIZED_COLOR}
              icon={null}
              parent={null}
              description="Movimientos sin un rubro informado por la red de tarjetas ni asignado. En CLP, sin transferencias internas."
              split={null}
            />
          );
        }
        if (!catalog) {
          return (
            <Message title="Rubro">
              {catalogError ? "No se pudieron cargar los rubros." : "Cargando..."}
            </Message>
          );
        }
        const code = MCC_PATTERN.test(key) ? key : null;
        const slug = code ? groupOfCode(code) : key;
        const group = catalog.groups.find((g) => g.slug === slug);
        if (!group) {
          return (
            <Message title="Rubro no encontrado">
              El enlace no corresponde a ningún rubro.
            </Message>
          );
        }
        return (
          <SpendDetail
            {...shared}
            subjectKey={key}
            name={
              code
                ? merchantCategoryText(code, merchantCategoryLabelOf(code, catalog.codes))
                : group.name
            }
            color={group.color}
            icon={group.icon}
            parent={code ? { id: group.slug, name: group.name } : null}
            description="Clasificación estándar de la red de tarjetas. En CLP, sin transferencias internas."
            split={code ? null : { title: "Por código", subcategories: [] }}
          />
        );
      }}
    </SpendDetailSheet>
  );
}

function Message({ title, children }: { title: string; children: string }) {
  return (
    <SheetHeader>
      <SheetTitle>{title}</SheetTitle>
      <SheetDescription>{children}</SheetDescription>
    </SheetHeader>
  );
}
