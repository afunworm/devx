// Color themes (/theme). These come with /dev/x, so there's always one, also before signing in. Any other is made in the chat
// with /themes create, in the same format (ThemeSchema in the protocol), and kept on the server.
// Only text and lines are colored: in a terminal the background stays its own.
import { TERMINAL_COLORS, ThemeSchema, type Theme } from "@devx/protocol";

export type { Theme } from "@devx/protocol";

export const THEMES: Record<string, Theme> = {
  matrix: {
    about: "green phosphor, follow the white rabbit",
    background: "#050b07",
    text: "#8cf5a2",
    dim: "#3f9c5a",
    border: "#23743c",
    title: "#39ff14",
    accent: "#39ff14",
    link: "#5fffd7",
    channel: "#00d75f",
    group: "#b6ff3b",
    unread: "#d7ff5f",
    mention: "#ffffff",
    ok: "#39ff14",
    warn: "#d7ff5f",
    error: "#ff5f5f",
    highlight: "#39ff14",
    match: "#b6ff3b",
    users: ["#39ff14", "#00ffaf", "#b6ff3b", "#5fffd7", "#00d75f", "#e4ff8a"],
  },
  amber: {
    about: "a 1983 amber monitor",
    background: "#120c02",
    text: "#ffc766",
    dim: "#b07a2a",
    border: "#8a5a14",
    title: "#ffb000",
    accent: "#ffb000",
    link: "#ffe0a3",
    channel: "#ff9500",
    group: "#ffd75f",
    unread: "#ffffaf",
    mention: "#ffffff",
    ok: "#ffd75f",
    warn: "#ffffaf",
    error: "#ff5f3c",
    highlight: "#ffb000",
    match: "#ffe0a3",
    users: ["#ffb000", "#ffd75f", "#ff8c42", "#ffe0a3", "#e6b800", "#ffa07a"],
  },
  cyberpunk: {
    about: "neon pink and cyan",
    background: "#0d0a1a",
    text: "#e6e1ff",
    dim: "#8a7fb8",
    border: "#7a3fb8",
    title: "#ff2a9d",
    accent: "#00f0ff",
    link: "#00f0ff",
    channel: "#00f0ff",
    group: "#ff2a9d",
    unread: "#fcee0a",
    mention: "#ff2a9d",
    ok: "#05ffa1",
    warn: "#fcee0a",
    error: "#ff4060",
    highlight: "#fcee0a",
    match: "#00f0ff",
    users: ["#00f0ff", "#ff6ac1", "#fcee0a", "#05ffa1", "#b98cff", "#ff9e64"],
  },
  nord: {
    about: "calm arctic blues",
    background: "#242933",
    text: "#d8dee9",
    dim: "#7b88a1",
    border: "#4c566a",
    title: "#88c0d0",
    accent: "#88c0d0",
    link: "#81a1c1",
    channel: "#8fbcbb",
    group: "#b48ead",
    unread: "#ebcb8b",
    mention: "#d08770",
    ok: "#a3be8c",
    warn: "#ebcb8b",
    error: "#e0707c",
    highlight: "#ebcb8b",
    match: "#88c0d0",
    users: ["#88c0d0", "#a3be8c", "#b48ead", "#ebcb8b", "#d08770", "#81a1c1"],
  },
  contrast: {
    about: "high contrast, for dark backgrounds",
    background: "#000000",
    text: "#ffffff",
    dim: "#d6d6d6",
    border: "#ffffff",
    title: "#ffff00",
    accent: "#00ffff",
    link: "#7fdcff",
    channel: "#00ffff",
    group: "#ffb3ff",
    unread: "#ffff00",
    mention: "#ffff00",
    ok: "#00ff00",
    warn: "#ffff00",
    error: "#ffa3a3",
    highlight: "#ffff00",
    match: "#00ffff",
    users: ["#ffff00", "#00ffff", "#00ff00", "#ffb84d", "#ffb3ff", "#a8d1ff"],
  },
  "contrast-light": {
    about: "high contrast, for light backgrounds",
    background: "#ffffff",
    text: "#000000",
    dim: "#3d3d3d",
    border: "#000000",
    title: "#00008b",
    accent: "#5a0078",
    link: "#0000b8",
    channel: "#00008b",
    group: "#5a0078",
    unread: "#8b0000",
    mention: "#8b0000",
    ok: "#004d00",
    warn: "#5c3300",
    error: "#8b0000",
    highlight: "#ffe600",
    match: "#7fe9ff",
    users: ["#00008b", "#8b0000", "#004d00", "#5a0078", "#004a4a", "#5c3300"],
  },
  dracula: {
    about: "purple, pink and a bit of fang",
    background: "#21222c",
    text: "#f8f8f2",
    dim: "#8d9ac7",
    border: "#6272a4",
    title: "#ff79c6",
    accent: "#bd93f9",
    link: "#8be9fd",
    channel: "#8be9fd",
    group: "#ff79c6",
    unread: "#f1fa8c",
    mention: "#ffb86c",
    ok: "#50fa7b",
    warn: "#f1fa8c",
    error: "#ff6e6e",
    highlight: "#f1fa8c",
    match: "#8be9fd",
    users: ["#8be9fd", "#50fa7b", "#ffb86c", "#ff79c6", "#bd93f9", "#f1fa8c"],
  },
  gruvbox: {
    about: "warm and retro",
    background: "#1d2021",
    text: "#ebdbb2",
    dim: "#a89984",
    border: "#7c6f64",
    title: "#fabd2f",
    accent: "#fe8019",
    link: "#83a598",
    channel: "#8ec07c",
    group: "#d3869b",
    unread: "#fabd2f",
    mention: "#fe8019",
    ok: "#b8bb26",
    warn: "#fabd2f",
    error: "#fb6b5b",
    highlight: "#fabd2f",
    match: "#8ec07c",
    users: ["#fabd2f", "#b8bb26", "#83a598", "#d3869b", "#8ec07c", "#fe8019"],
  },
  tokyo: {
    about: "a city at night",
    background: "#16161e",
    text: "#c0caf5",
    dim: "#7f88b5",
    border: "#4f5b93",
    title: "#7aa2f7",
    accent: "#bb9af7",
    link: "#7dcfff",
    channel: "#7dcfff",
    group: "#bb9af7",
    unread: "#e0af68",
    mention: "#ff9e64",
    ok: "#9ece6a",
    warn: "#e0af68",
    error: "#f7768e",
    highlight: "#e0af68",
    match: "#7dcfff",
    users: ["#7aa2f7", "#9ece6a", "#e0af68", "#bb9af7", "#7dcfff", "#f7768e"],
  },
  synthwave: {
    about: "sunset over a neon grid",
    background: "#1c1528",
    text: "#f5e6ff",
    dim: "#a58bc9",
    border: "#8a3ea8",
    title: "#ff7edb",
    accent: "#fede5d",
    link: "#36f9f6",
    channel: "#36f9f6",
    group: "#ff7edb",
    unread: "#fede5d",
    mention: "#ff8b39",
    ok: "#72f1b8",
    warn: "#fede5d",
    error: "#fe6a6f",
    highlight: "#fede5d",
    match: "#36f9f6",
    users: ["#ff7edb", "#36f9f6", "#fede5d", "#72f1b8", "#ff8b39", "#c792ff"],
  },
  mono: {
    about: "shades of gray, no distractions",
    background: "#101010",
    text: "#dadada",
    dim: "#8a8a8a",
    border: "#5f5f5f",
    title: "#ffffff",
    accent: "#ffffff",
    link: "#c6c6c6",
    channel: "#e4e4e4",
    group: "#b2b2b2",
    unread: "#ffffff",
    mention: "#ffffff",
    ok: "#e4e4e4",
    warn: "#ffffff",
    error: "#ffffff",
    highlight: "#d0d0d0",
    match: "#ffffff",
    users: ["#ffffff", "#dadada", "#b8b8b8", "#c6c6c6", "#a8a8a8", "#eeeeee"],
  },
  classic: {
    about: "your terminal's own colors (best on a light background)",
    background: "#ffffff",
    border: "gray",
    title: "cyanBright",
    accent: "cyan",
    link: "blueBright",
    channel: "cyan",
    group: "magenta",
    unread: "yellow",
    mention: "magentaBright",
    ok: "green",
    warn: "yellow",
    error: "red",
    highlight: "yellow",
    match: "cyan",
    users: ["cyan", "green", "magenta", "yellow", "blueBright", "redBright", "cyanBright", "greenBright", "magentaBright"],
  },
};

export const DEFAULT_THEME = "matrix";

export const isTheme = (name: string | null | undefined): name is string => !!name && Object.hasOwn(THEMES, name);

const { about: _, users: __, ...single } = ThemeSchema.shape;
/** The colors that a theme has, apart from the list for usernames. */
export const COLORS = Object.keys(single) as Exclude<keyof Theme, "about" | "users">[];

const luminance = (hex: string): number => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
/** WCAG contrast between two #colors: 1 (the same) to 21. */
export const contrast = (a: string, b: string): number => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);
export const isLight = (hex: string): boolean => luminance(hex) > 0.4;

/** "title=#ff8800 about=sunset at sea users=#aaaaaa,#bbbbbb" on top of a theme. A string says what's wrong. */
export function changeTheme(base: Theme, words: string[]): Theme | string {
  const out: Record<string, unknown> = { ...base };
  let last = "";
  for (const w of words) {
    const at = w.indexOf("=");
    const key = w.slice(0, at).toLowerCase();
    if (at < 1) {
      if (last !== "about") return `“${w}”: expected a color and its value, like title=#ff8800`;
      out.about += ` ${w}`;
      continue;
    }
    const value = w.slice(at + 1);
    if (key === "about") out.about = value;
    else if (key === "users") out.users = value.split(",").filter(Boolean);
    else if ((COLORS as string[]).includes(key)) out[key] = value;
    else return `A theme has no “${key}”. It has about, ${COLORS.join(", ")} and users`;
    last = key;
  }
  const r = ThemeSchema.safeParse(out);
  if (r.success) return r.data;
  const { path } = r.error.issues[0]!;
  const what = String(path[0]);
  if (what === "about") return "about can have 60 characters at most";
  return what === "users" ? "users needs 1 to 16 colors, like users=#ff8800,#00aaff" : `${what}: expected a color like #ff8800, or one of the terminal's own: ${TERMINAL_COLORS.join(", ")}`;
}

/** A theme as the words that make it. */
export const themeWords = (t: Theme): string[] => [`about=${t.about}`, ...COLORS.flatMap((c) => (t[c] ? [`${c}=${t[c]}`] : [])), `users=${t.users.join(",")}`];

/** For headings: never the color of commands, which some themes also have for titles. */
export const headingColor = (t: Theme): string | undefined => [t.title, t.unread, t.text].find((c) => c !== t.accent);

/** Colors that are hard to read: on the theme's background or, without one, on a usual dark one. */
export function hardToRead(t: Theme): string[] {
  const bg = t.background?.startsWith("#") ? t.background : "#0c0c0c";
  const low = (c: string | undefined, on: string) => !!c?.startsWith("#") && contrast(c, on) < 3;
  return [
    ...COLORS.filter((c) => c !== "background" && c !== "border" && (c === "highlight" || c === "match" ? low(t[c], "#000000") : low(t[c], bg))),
    ...(t.users.some((c) => low(c, bg)) ? ["users"] : []),
  ];
}
