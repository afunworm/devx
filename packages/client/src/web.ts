// What the web app (packages/web) uses of the client. Nothing here may need Node.js at run time, apart from what its build replaces.
export { Api, ApiError } from "./api.js";
export { choices, type Choice, type ChoiceChannel } from "./choices.js";
export type { ConnState } from "./connection.js";
export * from "./format.js";
export { gifName } from "./giphy.js";
export { blocksOf, parseMarkdown, tableWidth, type Block, type Span } from "./markdown.js";
export { people, write } from "./people.js";
export { buildItems, type Item } from "./items.js";
export { gapBefore, isHeading, pageBlocks } from "./page.js";
export { headingColor } from "./themes.js";
export { isSwitch, type Field, type Panel } from "./panel.js";
export { ChatModel, type Results } from "./model.js";
export { DEFAULT_THEME, isLight, THEMES, type Theme } from "./themes.js";
