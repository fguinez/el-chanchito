"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";

const TABS = [
  { href: "/expenses", label: "Transacciones" },
  { href: "/expenses/categories", label: "Categorías" },
  { href: "/expenses/rubros", label: "Rubros" },
  { href: "/expenses/recurring", label: "Recurrentes" },
];

/** Gastos' sections; the sidebar keeps Gastos active on every one. */
export function ExpensesTabs() {
  const pathname = usePathname();
  return (
    <nav aria-label="Secciones de Gastos" className="flex flex-wrap border-b sm:gap-1">
      {TABS.map((tab) => {
        const active = pathname === tab.href;
        return (
          <Link
            key={tab.href}
            href={tab.href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "-mb-px border-b-2 px-1.5 py-2 sm:px-3 text-sm font-medium transition-colors",
              active
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground"
            )}
          >
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}
