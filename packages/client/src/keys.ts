// What a function key does with its command (/keys).
import type { ConnectorCommand } from "@devx/protocol";
import { BUILT_IN, pluginName, resolve, resolvePlugin, type PluginCommand } from "./commands.js";

/** Commands of our own that do nothing useful without text. */
const NEED_TEXT = new Set("dm msg join j create new invite add rename topic gif giphy search find s team upload up".split(" "));

/**
 * "run": one key is enough. "type": it's only put in the input, for Enter: it needs more text, goes to someone outside, confirms
 * something, or skips a question. Null: there's no such command here.
 */
export function pressed(command: string, at: { isAdmin: boolean; here: readonly ConnectorCommand[]; plugins: ReadonlyMap<string, PluginCommand> }): "run" | "type" | null {
  const [, typed = "", rest = ""] = /^\/(\S+)\s*([^]*)$/.exec(command.trim()) ?? [];
  const cmd = typed.toLowerCase();
  const args = rest ? rest.split(/\s+/) : [];
  if (!cmd) return null;
  if (BUILT_IN.has(cmd)) {
    if (cmd === "yes" || cmd === "post" || args[0]?.toLowerCase() === "yes" || args.includes("-y")) return "type";
    if (!args.length && NEED_TEXT.has(cmd)) return "type";
    const line = resolve({ cmd, args, rest }, at.isAdmin);
    return "answer" in line && line.answer.startsWith("Usage:") ? "type" : "run";
  }
  const own = at.here.find((c) => c.name === cmd);
  if (own) return own.sends || (own.example && !own.optional && !rest) ? "type" : "run";
  const plugin = pluginName(cmd, at.plugins);
  if (!plugin) return null;
  const r = resolvePlugin(plugin, at.plugins.get(plugin)!, rest);
  return args.includes("-y") || ("answer" in r && r.answer.startsWith("Usage:")) ? "type" : "run";
}

/** "/markread && /archive next": one after the other, as in a shell. */
export const chainOf = (command: string): string[] => command.split(/ && (?=\/)/);

/** These go to another conversation. What came after them would be done there, to something nobody has looked at. */
const LEAVES = /^\/(next|previous|prev|open|dm|msg|join|j|leave|quit|exit|archive\s+next|threads?\s+(open|create)|channels?\s+(join|create)|groups?\s+create|servers?\s+(next|open|login|add))(\s|$)/i;
export const leavesTooEarly = (command: string): string | undefined => chainOf(command).slice(0, -1).find((c) => LEAVES.test(c));
