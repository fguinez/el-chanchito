// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import RootLayout from "@/app/layout";
import { ThemeSwitch } from "@/components/layout/theme-switch";
import { THEME_COLORS, THEME_STORAGE_KEY, themeScript } from "@/lib/theme";

vi.mock("next/font/google", () => ({
  Geist: () => ({ variable: "" }),
  Geist_Mono: () => ({ variable: "" }),
}));

// The theme script runs as the browser gets it, serialized. Each start uses its
// own window listeners and observer, removed after the test.

const root = document.documentElement;
const system = Object.assign(new EventTarget(), { matches: false });
let listeners: AbortController;
let observers: MutationObserver[];

beforeEach(() => {
  system.matches = false;
  listeners = new AbortController();
  observers = [];
  vi.stubGlobal("matchMedia", () => system);
  vi.stubGlobal(
    "MutationObserver",
    class extends MutationObserver {
      constructor(callback: MutationCallback) {
        super(callback);
        observers.push(this);
      }
    }
  );
  const add = EventTarget.prototype.addEventListener;
  vi.spyOn(EventTarget.prototype, "addEventListener").mockImplementation(function (
    this: EventTarget,
    type,
    listener,
    options
  ) {
    const own = this === window || this === system;
    const base = typeof options === "object" ? options : { capture: options };
    add.call(this, type, listener, own ? { ...base, signal: listeners.signal } : options);
  });
});

afterEach(() => {
  cleanup();
  listeners.abort();
  observers.forEach((observer) => observer.disconnect());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  root.className = "";
  delete root.dataset.theme;
  document.head.innerHTML = "";
});

function start(stored?: string) {
  if (stored !== undefined) localStorage.setItem(THEME_STORAGE_KEY, stored);
  (0, eval)(themeScript());
}

function systemTurns(dark: boolean) {
  system.matches = dark;
  system.dispatchEvent(new Event("change"));
}

const isDark = () => root.classList.contains("dark");
const browserColor = () =>
  document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content;
const radio = (name: string) => screen.getByRole<HTMLInputElement>("radio", { name });

describe("theme script", () => {
  it.each([
    { stored: undefined, systemDark: true, choice: "light", dark: false },
    { stored: "sepia", systemDark: true, choice: "light", dark: false },
    { stored: "light", systemDark: true, choice: "light", dark: false },
    { stored: "dark", systemDark: false, choice: "dark", dark: true },
    { stored: "system", systemDark: false, choice: "system", dark: false },
    { stored: "system", systemDark: true, choice: "system", dark: true },
  ])("applies $stored on a system with dark=$systemDark", ({ stored, systemDark, choice, dark }) => {
    system.matches = systemDark;

    start(stored);

    expect(root.dataset.theme).toBe(choice);
    expect(isDark()).toBe(dark);
    expect(browserColor()).toBe(dark ? THEME_COLORS.dark : THEME_COLORS.light);
  });

  it.each([
    { stored: "system", follows: true },
    { stored: "light", follows: false },
  ])("with $stored stored, follows the system while open: $follows", ({ stored, follows }) => {
    start(stored);

    systemTurns(true);
    expect(isDark()).toBe(follows);

    systemTurns(false);
    expect(isDark()).toBe(false);
  });

  it("follows a choice made in another tab, and its clearing", () => {
    start();

    window.dispatchEvent(new StorageEvent("storage", { key: THEME_STORAGE_KEY, newValue: "dark" }));
    expect(isDark()).toBe(true);

    window.dispatchEvent(new StorageEvent("storage", { key: "other", newValue: "light" }));
    expect(isDark()).toBe(true);

    window.dispatchEvent(new StorageEvent("storage", { key: null, newValue: null }));
    expect(isDark()).toBe(false);
  });

  it("puts the theme back when React resets <html> and <head>", async () => {
    start("dark");

    root.removeAttribute("class");
    root.removeAttribute("data-theme");
    document.head.innerHTML = "";
    await Promise.resolve();

    expect(root.dataset.theme).toBe("dark");
    expect(isDark()).toBe(true);
    expect(browserColor()).toBe(THEME_COLORS.dark);
  });

  it("is in the <head> of every page", () => {
    const html = renderToStaticMarkup(<RootLayout>{null}</RootLayout>);

    expect(html.split("</head>")[0]).toContain(themeScript());
  });
});

describe("ThemeSwitch", () => {
  it("is a named group with the current theme checked", () => {
    start("system");

    render(<ThemeSwitch />);

    expect(screen.getByRole("group", { name: "Tema" })).toBeTruthy();
    expect(screen.getAllByRole("radio")).toHaveLength(3);
    expect(radio("Sistema").checked).toBe(true);
  });

  it("applies and remembers a choice", async () => {
    start();
    render(<ThemeSwitch />);

    await act(async () => fireEvent.click(radio("Oscuro")));

    expect(isDark()).toBe(true);
    expect(radio("Oscuro").checked).toBe(true);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
  });

  it("still applies a choice where storage is blocked", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("blocked"); },
      clear: () => {},
    });
    start();
    render(<ThemeSwitch />);

    await act(async () => fireEvent.click(radio("Oscuro")));

    expect(isDark()).toBe(true);
    expect(radio("Oscuro").checked).toBe(true);
  });

  it("keeps the desktop and phone copies in step", async () => {
    start();
    render(<><ThemeSwitch /><ThemeSwitch /></>);
    const [first, second] = screen.getAllByRole<HTMLInputElement>("radio", { name: "Oscuro" });

    await act(async () => fireEvent.click(second));

    expect(first.checked).toBe(true);
    expect(second.checked).toBe(true);
  });
});

describe("globals.css", () => {
  const css = readFileSync(path.resolve(__dirname, "../../app/globals.css"), "utf8");
  const block = (selector: string) =>
    css.slice(css.indexOf(`\n${selector} {`)).split("\n}")[0];

  /** A gray oklch token as the hex the browser paints. */
  function grayHex(source: string, token: string): string {
    const lightness = Number(source.match(new RegExp(`${token}: oklch\\(([\\d.]+) 0 0\\)`))![1]);
    const linear = lightness ** 3;
    const channel = linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055;
    return `#${Math.round(channel * 255).toString(16).padStart(2, "0").repeat(3)}`;
  }

  it.each([
    { selector: ":root", theme: "light" as const },
    { selector: ".dark", theme: "dark" as const },
  ])("$theme matches the browser bar's color and sets color-scheme", ({ selector, theme }) => {
    expect(grayHex(block(selector), "--sidebar")).toBe(THEME_COLORS[theme]);
    expect(block(selector)).toContain(`color-scheme: ${theme};`);
  });

  it("raises in dark every dark text shade used without a dark: variant", () => {
    const src = path.resolve(__dirname, "../..");
    const shades = readdirSync(src, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".tsx") && !file.includes("__tests__"))
      .flatMap((file) => readFileSync(path.join(src, file), "utf8").match(/(["'`])[^"'`]*\1/g) ?? [])
      .filter((classes) => !classes.includes("dark:text-"))
      .flatMap((classes) => [...classes.matchAll(/\btext-([a-z]+-[6-9]00)\b/g)].map(([, shade]) => shade));

    expect(shades).toContain("red-600");
    expect(shades.filter((shade) => !block(".dark").includes(`--color-${shade}: `))).toEqual([]);
  });
});
