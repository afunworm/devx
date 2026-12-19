import { headingColor } from "devx/web";
// The terminal's themes as CSS variables. A page also needs a background, which the terminal keeps its own.
import { DEFAULT_THEME, isLight, THEMES, type Theme } from "devx/web";

/** "classic" uses the terminal's color names. These are readable on white, or stand for themselves. */
const NAMED: Record<string, string> = {
  gray: "#666666", cyan: "#006b7d", cyanBright: "#005a8c", blueBright: "#0000b8", magenta: "#7d1f8a", magentaBright: "#a3007a",
  yellow: "#7a5200", green: "#1c6b1c", greenBright: "#146b3a", red: "#b00020", redBright: "#b3261e", blue: "#0000b8",
  black: "#000000", white: "#dddddd", whiteBright: "#ffffff", yellowBright: "#8a6d00",
};
const hex = (c: string) => NAMED[c] ?? c;

export const palette = (t: Theme): string[] => t.users.map(hex);

export function applyTheme(t: Theme): void {
  const bg = hex(t.background ?? "#0c0f12");
  const light = isLight(bg);
  const root = document.documentElement;
  root.style.colorScheme = light ? "light" : "dark";
  const colors = { bg, text: t.text ?? (light ? "#111111" : "#dddddd"), dim: t.dim ?? "#666666", border: t.border, title: t.title, heading: headingColor(t) ?? t.title, accent: t.accent, link: t.link, channel: t.channel, group: t.group, unread: t.unread, mention: t.mention, ok: t.ok, warn: t.warn, error: t.error, highlight: t.highlight.startsWith("#") ? t.highlight : "#ffe600", match: t.match.startsWith("#") ? t.match : "#7fe9ff" };
  for (const [k, v] of Object.entries(colors)) root.style.setProperty(`--${k}`, hex(v));
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", bg);
  try {
    localStorage.setItem("theme", JSON.stringify(t)); // for the next start, before the server has told us
  } catch {
    /* private mode */
  }
}

/** The one from last time, until the server has told us. */
export function lastTheme(): Theme {
  try {
    const t = JSON.parse(localStorage.getItem("theme") ?? "") as Theme;
    if (Array.isArray(t.users) && typeof t.highlight === "string" && typeof t.match === "string") return t;
  } catch {
    /* none yet, or a name from before 2.11 */
  }
  return THEMES[DEFAULT_THEME]!;
}
