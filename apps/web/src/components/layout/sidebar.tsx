"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  LayoutDashboard,
  TrendingUp,
  Building2,
  Activity,
  Receipt,
  ChartPie,
  ArrowLeftRight,
  Tags,
  Workflow,
  KeyRound,
  LogOut,
  Menu,
} from "lucide-react";
import { ThemeSwitch } from "@/components/layout/theme-switch";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { cn } from "@/lib/utils";

const navItems = [
  { href: "/", label: "Inicio", icon: LayoutDashboard },
  { href: "/history", label: "Historial", icon: TrendingUp },
  { href: "/institutions", label: "Instituciones", icon: Building2 },
  { href: "/monitors", label: "Monitores", icon: Activity },
  { href: "/expenses", label: "Gastos", icon: Receipt },
  { href: "/categories", label: "Categorías", icon: Tags },
  { href: "/automations", label: "Automatizaciones", icon: Workflow },
  { href: "/budget", label: "Presupuesto", icon: ChartPie },
  { href: "/transfers", label: "Transferencias", icon: ArrowLeftRight },
  { href: "/credentials", label: "Credenciales", icon: KeyRound },
];

/** Tailwind's `md`, where the fixed sidebar replaces the menu button. */
const DESKTOP_QUERY = "(min-width: 48rem)";

/**
 * Dashboard navigation: a fixed column from `md`, a top bar with a menu button
 * below it. CSS alone picks which one shows, so the first paint is right.
 */
export function Sidebar() {
  const pathname = usePathname();
  const router = useRouter();
  const [menuOpen, setMenuOpen] = useState(false);
  // Covers navigations that skip the links' onClick, such as the back button.
  const [menuPathname, setMenuPathname] = useState(pathname);
  if (menuPathname !== pathname) {
    setMenuPathname(pathname);
    setMenuOpen(false);
  }
  // Only meaningful when DASHBOARD_PASSWORD is configured; the session endpoint
  // is the single source of truth for that.
  const [canLogOut, setCanLogOut] = useState(false);

  useEffect(() => {
    let active = true;
    fetch("/api/auth/session")
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (active && data) setCanLogOut(Boolean(data.enabled && data.authenticated));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  // The open menu is modal: left open past `md` (a rotated phone), it would
  // block the page.
  useEffect(() => {
    if (!menuOpen) return;
    const desktop = window.matchMedia(DESKTOP_QUERY);
    const close = () => setMenuOpen(false);
    desktop.addEventListener("change", close);
    return () => desktop.removeEventListener("change", close);
  }, [menuOpen]);

  async function handleLogout() {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } finally {
      router.replace("/login");
      router.refresh();
    }
  }

  const links = (
    <SidebarLinks
      pathname={pathname}
      onNavigate={() => setMenuOpen(false)}
      onLogout={canLogOut ? handleLogout : undefined}
    />
  );

  return (
    <>
      <header className="flex h-14 shrink-0 items-center gap-2 border-b bg-sidebar px-2 text-sidebar-foreground md:hidden">
        <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
          <SheetTrigger asChild>
            <Button variant="ghost" size="icon-lg" aria-label="Abrir menú">
              <Menu className="size-5" />
            </Button>
          </SheetTrigger>
          <SheetContent
            side="left"
            aria-describedby={undefined}
            onOpenAutoFocus={(event) => {
              // Radix skips links, which would leave "Cerrar sesión" focused.
              event.preventDefault();
              (event.currentTarget as HTMLElement).focus();
            }}
            className="w-64 gap-0 bg-sidebar text-sidebar-foreground"
          >
            <div className="flex h-14 shrink-0 items-center border-b px-4">
              <SheetTitle className="text-lg">Finanzas</SheetTitle>
            </div>
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
              {links}
            </div>
          </SheetContent>
        </Sheet>
        <h1 className="text-lg font-semibold">Finanzas</h1>
      </header>
      <aside className="hidden h-full w-64 flex-col overflow-y-auto border-r bg-sidebar text-sidebar-foreground md:flex">
        <div className="flex h-14 shrink-0 items-center border-b px-4">
          <h1 className="text-lg font-semibold">Finanzas</h1>
        </div>
        {links}
      </aside>
    </>
  );
}

function SidebarLinks({
  pathname,
  onNavigate,
  onLogout,
}: {
  pathname: string;
  onNavigate: () => void;
  /** Absent when there is no session to close. */
  onLogout?: () => void;
}) {
  return (
    <>
      <nav className="flex-1 space-y-1 p-2">
        {navItems.map((item) => {
          const isActive =
            pathname === item.href ||
            (item.href !== "/" && pathname.startsWith(item.href));
          return (
            <Link
              key={item.href}
              href={item.href}
              onClick={onNavigate}
              className={cn(
                "flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors",
                isActive
                  ? "bg-sidebar-accent text-sidebar-accent-foreground"
                  : "text-sidebar-foreground/70 hover:bg-sidebar-accent/50 hover:text-sidebar-accent-foreground"
              )}
            >
              <item.icon className="h-4 w-4" />
              {item.label}
            </Link>
          );
        })}
      </nav>
      <ThemeSwitch />
      {onLogout && (
        <div className="border-t p-2">
          <button
            type="button"
            onClick={onLogout}
            className="flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm font-medium text-sidebar-foreground/70 transition-colors hover:bg-sidebar-accent/50 hover:text-sidebar-accent-foreground"
          >
            <LogOut className="h-4 w-4" />
            Cerrar sesión
          </button>
        </div>
      )}
    </>
  );
}
