// A one-line text input. Ignores keys the app uses (Tab, Alt+…, ↑↓ with Alt, PgUp/PgDn).
// ↑/↓ on their own walk through what you sent before, like a shell.
import React, { useEffect, useRef, useState } from "react";
import { Text, useInput, usePaste } from "ink";
import { Dim, Hint, useTheme } from "./theme.js";

interface Props {
  value: string;
  /** `completable`: typed or pasted at the end of the line, not recalled with ↑. */
  onChange(value: string, completable: boolean): void;
  onSubmit(value: string): void;
  placeholder?: string;
  /** A secret: shown as dots, and not among what ↑ brings back. */
  mask?: boolean;
  /** The suggestion list is open, or a page while the line is empty: ↑/↓ are its keys, and Enter too once something was picked with them. */
  menu?: "open" | "picked";
  /** A settings panel is above it: an empty line only takes what this says yes to, the other keys are the panel's. */
  only?: (text: string) => boolean;
  /** Esc closes something else first, so it doesn't count for clearing the line. */
  escTaken?: boolean;
  /** Off while an overlay (the switcher) has the keyboard. */
  active?: boolean;
  /** Change it to move the cursor to the end (after setting `value` from outside). */
  toEnd?: number;
  /** What was sent before, newest first. Kept by whoever shows this input: each server has its own. */
  history?: string[];
  /** Columns available; long lines scroll horizontally to keep the cursor in view. */
  width?: number;
}

/** Esc pressed again within this time clears the line. */
const ESC_TWICE_MS = 700;

export function LineInput({ value, onChange, onSubmit, placeholder, active = true, width = 80, toEnd, menu, mask, history, escTaken, only }: Props) {
  const [cursor, setCursor] = useState(value.length);
  const own = useRef<string[]>([]);
  const sent = { current: history ?? own.current };
  const remember = (v: string) => {
    if (v.trim() && !mask) sent.current.unshift(v);
  };
  const recall = useRef(-1); // index into `sent` while browsing, -1 = editing a new line
  const theme = useTheme();
  const pos = Math.min(cursor, value.length);

  useEffect(() => setCursor(value.length), [toEnd]);

  // Several keys can arrive at once (held Backspace, a slow SSH link), before React has rendered the first: each one works
  // on this, not on the last render's value.
  const live = useRef({ value, pos });
  live.current = { value, pos };

  const set = (v: string, c: number, completable = true) => {
    live.current = { value: v, pos: Math.max(0, Math.min(c, v.length)) };
    onChange(v, completable && c >= v.length);
    setCursor(live.current.pos);
  };

  const move = (c: number) => {
    live.current.pos = c;
    setCursor(c);
  };

  const escAt = useRef(0);

  useInput((input, key) => {
    const { value, pos } = live.current;
    if (key.escape && escTaken) {
      escAt.current = 0;
      return;
    }
    if (key.escape) {
      // Twice clears the line. It can arrive as one key press (Ink then calls it Alt+Esc). ↑ brings the text back.
      const twice = key.meta || Date.now() - escAt.current < ESC_TWICE_MS;
      escAt.current = twice ? 0 : Date.now();
      if (!twice || !value) return;
      remember(value);
      recall.current = -1;
      return set("", 0);
    }
    escAt.current = 0;
    if (key.meta || key.tab || key.pageUp || key.pageDown || key.escape || (key.ctrl && input === "k")) return;
    if (only && !value && (key.return || !input || key.ctrl || !only(input))) return;
    if (menu && (key.upArrow || key.downArrow)) return;
    if (menu === "picked" && key.return) return;
    if (key.return) {
      remember(value);
      sent.current.length = Math.min(sent.current.length, 50);
      recall.current = -1;
      live.current = { value: "", pos: 0 };
      onSubmit(value);
      setCursor(0);
      return;
    }
    if (key.upArrow || key.downArrow) {
      if (mask) return;
      const next = recall.current + (key.upArrow ? 1 : -1);
      if (next < -1 || next >= sent.current.length) return;
      recall.current = next;
      const v = next === -1 ? "" : sent.current[next]!;
      return set(v, v.length, false);
    }
    if (key.leftArrow) return move(Math.max(0, pos - 1));
    if (key.rightArrow) return move(Math.min(value.length, pos + 1));
    if (key.home || (key.ctrl && input === "a")) return move(0);
    if (key.end || (key.ctrl && input === "e")) return move(value.length);
    if (key.ctrl && input === "u") return set(value.slice(pos), 0);
    if (key.ctrl && input === "w") {
      const start = value.slice(0, pos).replace(/\S+\s*$/, "").length;
      return set(value.slice(0, start) + value.slice(pos), start);
    }
    // Most terminals send DEL (0x7f) for Backspace, which Ink reports as `delete`.
    if (key.backspace || key.delete) {
      if (pos === 0) return;
      return set(value.slice(0, pos - 1) + value.slice(pos), pos - 1);
    }
    if (key.ctrl || !input) return;
    // Over a slow link (SSH) several keys can arrive in one chunk, Enter included: "hello\r".
    const lines = input.split(/\r\n?|\n/);
    let v = value;
    let p = pos;
    lines.forEach((line, i) => {
      const text = line.replace(/[\x00-\x1f]/g, "");
      v = v.slice(0, p) + text + v.slice(p);
      p += text.length;
      if (i < lines.length - 1) {
        remember(v);
        recall.current = -1;
        onSubmit(v);
        v = "";
        p = 0;
      }
    });
    if (v !== value || p !== pos) set(v, p);
  }, { isActive: active });

  // Pasted text arrives whole (bracketed paste): keep its line breaks, shown as ⏎.
  usePaste((text) => {
    const { value, pos } = live.current;
    const clean = text.replace(/\r\n?/g, "\n").replace(/[\x00-\x09\x0b-\x1f]/g, "");
    if (clean && (!only || value || only(clean))) set(value.slice(0, pos) + clean + value.slice(pos), pos + clean.length);
  }, { isActive: active });

  if (!value && placeholder) {
    return (
      <Text>
        <Text inverse color={theme.text}> </Text>
        <Dim>
          <Hint>{placeholder}</Hint>
        </Dim>
      </Text>
    );
  }
  const show = (s: string) => (mask ? "•".repeat(s === " " ? 0 : s.length) || s : s.replace(/\n/g, "⏎"));
  const room = Math.max(4, width - 1);
  const start = Math.max(0, pos - room + 1);
  const end = start + room;
  return (
    <Text wrap="truncate" color={theme.text}>
      {start > 0 ? <Dim>…</Dim> : null}
      {show(value.slice(start > 0 ? start + 1 : 0, pos))}
      <Text inverse>{show(value[pos] ?? " ")}</Text>
      {show(value.slice(pos + 1, end))}
    </Text>
  );
}
