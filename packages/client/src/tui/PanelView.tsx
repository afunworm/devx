// The settings panel, in the place of the conversation. Typing starts changing the field it's on. Only a "/" goes to the input
// below, and never on a secret: a password mustn't end up where Enter sends it to everyone.
import React, { useEffect, useState } from "react";
import { Box, Text, useInput, usePaste } from "ink";
import { cutTo as cut, displayWidth, lastRows } from "../format.js";
import { isSwitch, shownValue, type Field, type Panel, type PanelRow } from "../panel.js";
import { headingColor } from "../themes.js";
import { LineInput } from "./LineInput.js";
import { Dim, useTheme } from "./theme.js";

const wrapText = (text: string, width: number) => lastRows(text, width, Infinity);

interface Props {
  panel: Panel;
  width: number;
  height: number;
  active: boolean;
  /** A field is being typed in, or not anymore. */
  onFilling(on: boolean): void;
  /** There's a command in the input below. */
  taken(): boolean;
  onLeave(): void;
  onOpen(open: () => unknown): void;
}

export function PanelView({ panel, width, height, active, onFilling, taken, onLeave, onOpen }: Props) {
  const theme = useTheme();
  /** What's being typed, for that field. */
  const [edit, setEdit] = useState<{ field: Field; text: string } | null>(null);
  const { spec, current } = panel;
  const filling = edit !== null;
  useEffect(() => {
    onFilling(filling);
    return () => onFilling(false);
  }, [filling]);
  // Another panel came: what was being typed was for the one before
  useEffect(() => setEdit(null), [panel]);

  /** What's there to change. A default can be taken out, where nothing at all is a choice too. */
  const startText = (field: Field) => (field.secret ? "" : panel.valueOf(field) || (field.none ? (field.fallback ?? "") : ""));
  const start = (field: Field, text: string) => !field.locked && !panel.saving && setEdit({ field, text });
  const finish = () => {
    if (!edit) return;
    // Nothing typed for a secret: it stays as it is
    const { field, text } = edit;
    if (text.trim() ? text !== startText(field) : startText(field) && !field.secret) text.trim() ? panel.set(field, text) : panel.clear(field);
    setEdit(null);
  };

  /** Typed without Enter first: it takes the place of what was there. Esc brings that back. */
  const type = (text: string) => {
    const on = panel.current;
    const clean = text.replace(/[\x00-\x1f]/g, "").trimStart();
    if (taken() || on?.kind !== "field" || on.field.choices || !clean || (clean.startsWith("/") && !on.field.secret && !on.field.command)) return;
    if (on.field.locked || panel.saving) return;
    onFilling(true);
    setEdit((e) => ({ field: on.field, text: (e?.text ?? "") + clean })); // the next key can come before this is on screen
  };
  usePaste((text) => type(text), { isActive: active && !filling });

  useInput(
    (ch, key) => {
      if (key.ctrl && ch === "s") {
        finish();
        return void panel.save();
      }
      if (edit) {
        if (key.escape) setEdit(null);
        else if (key.upArrow || key.downArrow || key.tab) {
          finish();
          panel.move(key.upArrow || (key.tab && key.shift) ? -1 : 1);
        }
        return;
      }
      if (key.escape) return onLeave();
      if (key.tab) return spec.guide ? onOpen(() => spec.guide!()) : panel.move(key.shift ? -1 : 1);
      if (key.meta || key.ctrl) return;
      if (key.upArrow || key.downArrow) return panel.move(key.upArrow ? -1 : 1);
      if (key.pageUp || key.pageDown) return panel.move(key.pageUp ? -8 : 8);
      if (key.home || key.end) return panel.move(key.home ? -1000 : 1000);
      const on = panel.current;
      if (!on) return;
      if (on.kind === "save") return key.return ? void panel.save() : undefined;
      if (on.kind === "link") return key.return || key.rightArrow ? onOpen(() => on.link.open()) : undefined;
      const { field } = on;
      if (field.choices) {
        if (key.return || ch === " " || key.rightArrow) panel.turn(field);
        else if (key.leftArrow) panel.turn(field, -1);
        else if (key.delete || key.backspace) panel.set(field, "");
        return;
      }
      if (key.return) return start(field, startText(field));
      if (key.delete || key.backspace) return panel.clear(field);
      type(ch);
    },
    { isActive: active },
  );

  // ------------------------------------------------------------------ layout
  const rows = panel.rows();
  const nameOf = (r: PanelRow) => ("field" in r ? (r.field.label ?? r.field.name) : "link" in r ? r.link.name : "");
  const nameW = Math.min(Math.max(8, ...rows.map((r) => displayWidth(nameOf(r)))), Math.floor(width / 2));
  const valueW = Math.max(8, width - nameW - 5);
  const isOn = (r: PanelRow) => (current?.kind === "field" && "field" in r && r.field === current.field) || (current?.kind === "link" && "link" in r && r.link === current.link);

  // What the field is about, under the list: always in the same place.
  const f = current?.kind === "field" ? current.field : null;
  const about = f ? `${f.about}${f.locked ? ` (${f.locked})` : ""}${f.example && !f.choices && !f.secret ? `. Like: ${f.example}` : ""}${f.choices && !isSwitch(f) ? `. One of: ${f.choices.join(", ")}` : ""}` : current?.kind === "save" ? (panel.count ? `${panel.count} changed, not saved yet` : "nothing changed yet") : "";
  const aboutRows = wrapText(about, width - 1).slice(0, 4);
  const noteRows = panel.saving ? ["Saving…"] : panel.note ? wrapText(panel.note.text, width - 1).slice(0, 5) : [];
  const keys = edit
    ? "Enter done · Esc as it was · Ctrl+S save"
    : `↑↓ move · ${f?.locked ? "" : f?.choices ? (isSwitch(f) ? "Space switch · " : "←→ choose · ") : f ? `Enter edit · Del ${!f.none ? "forget" : panel.clears(f) === "none" ? "clear" : f.fallback ? "default" : "clear"} · ` : current?.kind === "link" ? "Enter open · " : ""}${spec.guide ? "Tab guide · " : ""}${spec.save ? "Ctrl+S save · " : ""}Esc ${spec.back ? "back" : "close"}`;
  const keyRows = wrapText(keys, width - 1);
  const hasSave = panel.stops().some((s) => s.kind === "save");
  const list: (PanelRow | "gap" | "save")[] = rows.flatMap((r, i): (PanelRow | "gap")[] => ("heading" in r && i ? ["gap", r] : [r]));
  if (hasSave) list.push("gap", "save");
  const head = 2 + (spec.state ? 1 : 0);
  const room = Math.max(3, height - head - keyRows.length - 5 - noteRows.length); // the help below has 4 rows and a gap
  const at = Math.max(0, list.findIndex((r) => (r === "save" ? current?.kind === "save" : r !== "gap" && isOn(r))));
  const from = Math.max(0, Math.min(at - Math.floor(room / 2), list.length - room));

  return (
    <Box flexDirection="column" width={width} height={height}>
      <Text bold color={theme.title} wrap="truncate">
        {spec.title}
      </Text>
      {spec.state ? (
        <Text wrap="truncate" color={spec.state.startsWith("ready") ? theme.ok : theme.warn}>
          {spec.state}
        </Text>
      ) : null}
      <Text> </Text>
      {list.slice(from, from + room).map((r, i) => {
        if (r === "gap") return <Text key={from + i}> </Text>;
        if (r === "save")
          return (
            <Text key="save" color={current?.kind === "save" ? theme.accent : theme.text} bold={current?.kind === "save"}>
              {`${current?.kind === "save" ? "› " : "  "}[ Save${panel.count ? ` ${panel.count} change${panel.count === 1 ? "" : "s"}` : ""} ]`}
            </Text>
          );
        if ("heading" in r)
          return (
            <Text key={`h${r.heading}`} bold color={headingColor(theme)} wrap="truncate">
              {r.heading}
            </Text>
          );
        const on = isOn(r);
        const name = cut(nameOf(r), nameW);
        const label = `${on ? "› " : "  "}${name}${" ".repeat(Math.max(0, nameW - displayWidth(name)))}  `;
        if ("link" in r)
          return (
            <Text key={`l${r.link.name}`} wrap="truncate">
              <Text color={on ? theme.accent : theme.text} bold={on}>{label}</Text>
              <Dim>{cut(`› ${r.link.about}`, valueW)}</Dim>
            </Text>
          );
        const { field } = r;
        const changed = panel.isChanged(field);
        const value = panel.valueOf(field);
        const shown = shownValue(field, value, changed);
        return (
          <Box key={`f${field.name}`} height={1}>
            <Text color={on ? theme.accent : field.locked ? (theme.dim ?? "gray") : theme.text} bold={on}>{label}</Text>
            {edit && edit.field.name === field.name ? (
              <LineInput value={edit.text} onChange={(text) => setEdit({ field, text })} onSubmit={finish} width={valueW} active={active} mask={!!field.secret} menu="open" escTaken placeholder={field.secret ? "hidden: paste it here, then Enter" : (field.example ?? "")} history={[]} />
            ) : (
              <Text wrap="truncate" color={changed || shown === "missing" ? theme.warn : value || (field.secret && field.set) ? theme.text : (theme.dim ?? "gray")}>
                {cut(`${changed ? "* " : ""}${shown}`, valueW)}
              </Text>
            )}
          </Box>
        );
      })}
      <Box flexGrow={1} />
      {noteRows.map((l, i) => (
        <Text key={`n${i}`} color={panel.note?.bad ? theme.warn : theme.ok} wrap="truncate">
          {l}
        </Text>
      ))}
      <Box height={4} flexDirection="column" justifyContent="flex-end">
        {aboutRows.map((l, i) => (
          <Text key={`a${i}`} color={theme.text} wrap="truncate">
            {l}
          </Text>
        ))}
      </Box>
      {keyRows.map((l, i) => (
        <Dim key={`k${i}`} wrap="truncate">
          {l}
        </Dim>
      ))}
    </Box>
  );
}
