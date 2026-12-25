"use client";

import { useId, useSyncExternalStore } from "react";
import { Monitor, Moon, Sun, type LucideIcon } from "lucide-react";
import { currentTheme, setTheme, subscribeToTheme, THEMES, type Theme } from "@/lib/theme";

const OPTIONS: Record<Theme, { label: string; icon: LucideIcon }> = {
  light: { label: "Claro", icon: Sun },
  dark: { label: "Oscuro", icon: Moon },
  system: { label: "Sistema", icon: Monitor },
};

/** Light, dark or the system's theme, as native radios: one tab stop, moved
 *  with the arrow keys. */
export function ThemeSwitch() {
  const name = useId();
  // The server cannot know the choice, so nothing is checked until hydration.
  const theme = useSyncExternalStore(subscribeToTheme, currentTheme, () => null);

  return (
    <fieldset className="relative border-t p-2">
      <legend className="sr-only">Tema</legend>
      <div className="grid grid-cols-3 gap-1">
        {THEMES.map((value) => {
          const { label, icon: Icon } = OPTIONS[value];
          return (
            <label
              key={value}
              className="relative flex cursor-pointer flex-col items-center gap-1 rounded-md px-1 py-2 text-xs font-medium text-sidebar-foreground/70 transition-colors hover:bg-sidebar-accent/50 hover:text-sidebar-accent-foreground has-checked:bg-sidebar-accent has-checked:text-sidebar-accent-foreground has-checked:inset-ring has-checked:inset-ring-sidebar-foreground/60 forced-colors:has-checked:border has-focus-visible:outline-2 has-focus-visible:outline-sidebar-foreground"
            >
              <input
                type="radio"
                name={name}
                value={value}
                checked={theme === value}
                onChange={() => setTheme(value)}
                className="sr-only"
              />
              <Icon aria-hidden className="h-4 w-4" />
              {label}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
