// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import DashboardLayout from "@/app/(dashboard)/layout";
import RootLayout from "@/app/layout";
import { Sidebar } from "@/components/layout/sidebar";

// The dashboard navigation below `md`. jsdom applies no CSS, so both layouts
// are in the document here; which one shows is only checked by its classes.

const nav = vi.hoisted(() => ({ pathname: "/", replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ replace: nav.replace, refresh: nav.refresh }),
}));
vi.mock("next/font/google", () => ({
  Geist: () => ({ variable: "" }),
  Geist_Mono: () => ({ variable: "" }),
}));

let crossBreakpoint: () => void;

beforeEach(() => {
  nav.pathname = "/";
  nav.replace.mockClear();
  const media = new EventTarget();
  crossBreakpoint = () => media.dispatchEvent(new Event("change"));
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => media)
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ enabled: true, authenticated: true }))
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Renders and lets the session request settle, which adds "Cerrar sesión". */
async function renderSidebar() {
  const view = render(<Sidebar />);
  await screen.findByRole("button", { name: "Cerrar sesión", hidden: true });
  return view;
}

const menuButton = () => screen.getByRole("button", { name: "Abrir menú", hidden: true });

function openMenu() {
  menuButton().focus();
  fireEvent.click(menuButton());
  return screen.getByRole("dialog", { name: "Finanzas" });
}

async function expectClosed() {
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
}

describe("Sidebar on small screens", () => {
  it("starts closed behind a labelled button, with the column kept for md", async () => {
    const { container } = await renderSidebar();

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(menuButton().getAttribute("aria-expanded")).toBe("false");
    expect(menuButton().closest("header")!.classList).toContain("md:hidden");
    const column = container.querySelector("aside")!.classList;
    expect(column).toContain("hidden");
    expect(column).toContain("md:flex");
  });

  it("opens every link and focuses the menu, not its log out button", async () => {
    const { container } = await renderSidebar();
    const hrefs = (root: Element) =>
      [...root.querySelectorAll("a")].map((a) => a.getAttribute("href"));

    const menu = openMenu();

    expect(hrefs(menu)).toEqual(hrefs(container.querySelector("aside")!));
    expect(hrefs(menu)).toHaveLength(10);
    expect(document.activeElement).toBe(menu);
    expect(menu.querySelector("nav")!.parentElement!.classList).toContain("overflow-y-auto");
  });

  it("closes on Escape and returns the focus to the button", async () => {
    await renderSidebar();

    fireEvent.keyDown(openMenu(), { key: "Escape" });

    await expectClosed();
    await waitFor(() => expect(document.activeElement).toBe(menuButton()));
  });

  it("closes on a click outside", async () => {
    await renderSidebar();
    openMenu();
    // Radix starts listening for outside clicks on the next tick.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    const overlay = document.querySelector('[data-slot="sheet-overlay"]')!;
    fireEvent.pointerDown(overlay, { button: 0, pointerType: "mouse" });
    fireEvent.click(overlay);

    await expectClosed();
  });

  it("closes when a link is followed, the current page's included", async () => {
    await renderSidebar();
    const link = within(openMenu()).getByRole("link", { name: "Inicio" });
    link.addEventListener("click", (event) => event.preventDefault());

    fireEvent.click(link);

    await expectClosed();
  });

  it("closes when the page changes without a click on a link", async () => {
    const { rerender } = await renderSidebar();
    openMenu();

    nav.pathname = "/budget";
    rerender(<Sidebar />);

    await expectClosed();
  });

  it("closes when the window grows past the breakpoint", async () => {
    await renderSidebar();
    openMenu();

    expect(matchMedia).toHaveBeenCalledWith("(min-width: 48rem)");
    act(() => crossBreakpoint());

    await expectClosed();
  });

  it("logs out from the menu", async () => {
    await renderSidebar();
    const menu = openMenu();

    fireEvent.click(within(menu).getByRole("button", { name: "Cerrar sesión" }));

    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith("/login"));
    expect(fetch).toHaveBeenCalledWith("/api/auth/logout", { method: "POST" });
  });

  it("has the theme switch in the column and in the menu", async () => {
    await renderSidebar();
    expect(screen.getAllByRole("group", { name: "Tema", hidden: true })).toHaveLength(1);

    expect(within(openMenu()).getByRole("group", { name: "Tema" })).toBeTruthy();
  });

  it("keeps the page content from scrolling the top bar away", async () => {
    render(<DashboardLayout>Contenido</DashboardLayout>);
    await screen.findByRole("button", { name: "Cerrar sesión", hidden: true });

    const main = screen.getByRole("main").classList;
    expect(main).toContain("relative");
    expect(main).toContain("overflow-y-auto");
  });

  it("reserves the top bar's height when Next checks if a new page's top is hidden", async () => {
    await renderSidebar();

    expect(menuButton().closest("header")!.classList).toContain("h-14");
    expect(RootLayout({ children: null }).props.className).toContain("max-md:scroll-pt-14");
  });
});
