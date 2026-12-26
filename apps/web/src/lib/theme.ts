// The dashboard's theme: light, dark or the system's. <html> holds the state:
// `data-theme` is the choice, and the `dark` class is on while it shows dark.

export const THEMES = ["light", "dark", "system"] as const;
export type Theme = (typeof THEMES)[number];

/** Until the person chooses, the dashboard looks as it did before the switch
 *  existed, whatever the system prefers. */
export const DEFAULT_THEME: Theme = "light";

export const THEME_STORAGE_KEY = "chanchito-theme";

/** `--sidebar` in globals.css as sRGB, the color of the dashboard's top bar on
 *  a phone. A browser's bar cannot read CSS variables. */
export const THEME_COLORS = { light: "#fafafa", dark: "#171717" } as const;

const THEME_EVENT = "chanchito:theme";

/**
 * Applies the stored theme and keeps it applied: on a choice in this tab
 * (`setTheme`) or another one, and when the system's preference changes.
 *
 * It runs as an inline script in <head>, before the first paint, so it is
 * serialized with `toString` and may only use its arguments and globals.
 */
export function startTheme(
  storageKey: string,
  eventName: string,
  themes: readonly string[],
  defaultTheme: string,
  colors: { light: string; dark: string }
) {
  const root = document.documentElement;
  const systemDark = window.matchMedia("(prefers-color-scheme: dark)");
  // Not rendered by React, which could put its own value back.
  const themeColor = document.createElement("meta");
  themeColor.name = "theme-color";
  let choice = defaultTheme;

  function apply(theme: string | null) {
    choice = theme !== null && themes.includes(theme) ? theme : defaultTheme;
    const dark = choice === "dark" || (choice === "system" && systemDark.matches);
    root.dataset.theme = choice;
    root.classList.toggle("dark", dark);
    themeColor.content = dark ? colors.dark : colors.light;
    if (!themeColor.isConnected) document.head.appendChild(themeColor);
  }

  function stored() {
    try {
      return localStorage.getItem(storageKey);
    } catch {
      return null;
    }
  }

  apply(stored());
  systemDark.addEventListener("change", () => apply(choice));
  window.addEventListener(eventName, (event) => apply((event as CustomEvent<string>).detail));
  window.addEventListener("storage", (event) => {
    // A null key means that another tab cleared the whole storage.
    if (event.key === storageKey || event.key === null) apply(event.newValue);
  });
  // React resets <html> and <head> when it recovers from a hydration error.
  new MutationObserver(() => {
    if (!root.dataset.theme) apply(choice);
  }).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
}

export function themeScript(): string {
  const args = [THEME_STORAGE_KEY, THEME_EVENT, THEMES, DEFAULT_THEME, THEME_COLORS];
  return `(${startTheme.toString()})(${args.map((arg) => JSON.stringify(arg)).join(",")})`;
}

/** Shows a theme and remembers it in this browser. Where storage is blocked,
 *  the choice lasts until the page is reloaded. */
export function setTheme(theme: Theme) {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {}
  window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: theme }));
}

export function currentTheme(): Theme | undefined {
  return document.documentElement.dataset.theme as Theme | undefined;
}

export function subscribeToTheme(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });
  return () => observer.disconnect();
}
