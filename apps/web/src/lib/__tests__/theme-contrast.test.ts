import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The WCAG AA contrast of the color tokens in globals.css, in both themes: text
// needs 4.5:1, and what carries meaning without text needs 3:1.

type Rgb = [number, number, number];

const globals = readFileSync(path.resolve(__dirname, "../../app/globals.css"), "utf8");
const tailwind = readFileSync(
  createRequire(import.meta.url).resolve("tailwindcss/theme.css"),
  "utf8"
);

/** The custom properties of the first block that `selector` opens. */
function properties(css: string, selector: string): Map<string, string> {
  const start = css.indexOf(`${selector} {`);
  if (start === -1) throw new Error(`No ${selector} block`);
  const block = css.slice(start, css.indexOf("}", start));
  return new Map([...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2]]));
}

const light = new Map([
  ...properties(tailwind, "@theme default"),
  ...properties(globals, ":root"),
]);
const themes = {
  light,
  dark: new Map([...light, ...properties(globals, ".dark")]),
};
type Theme = keyof typeof themes;

/** An opaque oklch() color as linear sRGB, clipped to the gamut. */
function oklchToLinear(lightness: number, chroma: number, hue: number): Rgb {
  const a = chroma * Math.cos((hue * Math.PI) / 180);
  const b = chroma * Math.sin((hue * Math.PI) / 180);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((channel) => Math.min(1, Math.max(0, channel))) as Rgb;
}

const toGamma = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);
const toLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);

/** A token's color as linear sRGB, following var() references. */
function resolve(theme: Theme, token: string): Rgb {
  if (token === "white") return [1, 1, 1];
  const value = themes[theme].get(`--${token}`);
  if (value === undefined) throw new Error(`No --${token} in ${theme}`);
  const reference = /^var\(--([\w-]+)\)$/.exec(value);
  if (reference) return resolve(theme, reference[1]);
  const oklch = /^oklch\(([\d.]+)(%?) ([\d.]+) ([\d.]+)\)$/.exec(value);
  if (!oklch) throw new Error(`Cannot read --${token}: ${value}`);
  return oklchToLinear(
    Number(oklch[1]) / (oklch[2] ? 100 : 1),
    Number(oklch[3]),
    Number(oklch[4])
  );
}

/** `color` painted at `alpha` over `under`, as browsers do: in gamma sRGB. */
function over(color: Rgb, alpha: number, under: Rgb): Rgb {
  return color.map((channel, i) =>
    toLinear(toGamma(channel) * alpha + toGamma(under[i]) * (1 - alpha))
  ) as Rgb;
}

function luminance([r, g, b]: Rgb): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** The ratio of `front` over `back`; "ring/50" is --ring at 50%. */
function contrast(theme: Theme, front: string, back: string): number {
  const paint = (name: string, under: Rgb) => {
    const [token, percent = "100"] = name.split("/");
    return over(resolve(theme, token), Number(percent) / 100, under);
  };
  const surface = paint(back, resolve(theme, "background"));
  const [low, high] = [luminance(surface), luminance(paint(front, surface))].sort(
    (a, b) => a - b
  );
  return (high + 0.05) / (low + 0.05);
}

const PAGE = ["background", "card", "popover"];
const SURFACES = [...PAGE, "muted"];
const on = (fronts: string[], backs: string[]) =>
  fronts.flatMap((front) => backs.map((back) => [front, back] as const));

const TEXT = [
  ...on(
    [
      "foreground",
      "muted-foreground",
      "destructive",
      "color-red-600",
      "color-green-600",
      "color-green-700",
      "color-amber-600",
      "color-violet-600",
      "color-blue-600",
    ],
    SURFACES
  ),
  ...on(["destructive-foreground"], PAGE),
  ["card-foreground", "card"],
  ["popover-foreground", "popover"],
  ["primary-foreground", "primary"],
  ["secondary-foreground", "secondary"],
  ["accent-foreground", "accent"],
  ["muted-foreground", "accent"],
  ["sidebar-foreground/70", "sidebar"],
  ["sidebar-accent-foreground", "sidebar-accent"],
] as const;

const NON_TEXT = [
  ...on(["ring/50"], PAGE),
  // An invalid field, or a red button, with the focus.
  ...on(["muted-foreground/80", "destructive/80"], SURFACES),
  ["sidebar-ring", "sidebar"],
  ...on(["budget-fixed", "budget-estimated", "budget-savings", "budget-remaining"], ["card"]),
] as const;

describe.each(["light", "dark"] as const)("the %s theme's contrast", (theme) => {
  it.each(TEXT)("%s is readable on %s", (front, back) => {
    expect(contrast(theme, front, back)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(NON_TEXT)("%s stands out on %s", (front, back) => {
    expect(contrast(theme, front, back)).toBeGreaterThanOrEqual(3);
  });
});

describe("the light theme's own pairs", () => {
  // Dark paints the red buttons at 60%, and its field borders are fainter.
  it.each(["destructive", "destructive/90"])("white is readable on %s", (back) => {
    expect(contrast("light", "white", back)).toBeGreaterThanOrEqual(4.5);
  });

  it.each([
    ...on(["color-red-600"], ["color-red-50", "color-violet-50"]),
    ["color-amber-600", "color-amber-50"],
  ] as const)(
    "%s is readable on %s",
    (front, back) => {
      expect(contrast("light", front, back)).toBeGreaterThanOrEqual(4.5);
    }
  );

  it.each(on(["input", "ring/50"], SURFACES))("%s stands out on %s", (front, back) => {
    expect(contrast("light", front, back)).toBeGreaterThanOrEqual(3);
  });
});

it("agrees with a known ratio", () => {
  // Tailwind's red-600 (#e7000b) on white, which Chromium also paints at 4.77.
  const red = oklchToLinear(0.577, 0.245, 27.325);
  expect(1.05 / (luminance(red) + 0.05)).toBeCloseTo(4.77, 1);
});
