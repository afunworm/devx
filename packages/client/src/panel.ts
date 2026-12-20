// A settings panel: what can be set, what was changed and not saved yet, and where the cursor is. The terminal and the web app
// draw it. What a plugin or connector says about its settings only ends up here as text: they never draw anything themselves.

export interface Field {
  name: string;
  /** Shown instead of the name, which has to be another one for each field. */
  label?: string;
  /** It takes a command, so a "/" typed on it is its own. */
  command?: boolean;
  about: string;
  /** As it's saved. "": not set. Always "" for a secret. */
  value: string;
  /** What counts while it isn't set. */
  fallback?: string;
  /** The value that means nothing at all, not even the fallback. Clearing it gives this first, and then the fallback back. */
  none?: string;
  secret?: boolean;
  /** For a secret: there is one. */
  set?: boolean;
  choices?: readonly string[];
  required?: boolean;
  example?: string;
  /** Only used while these others have one of these values. */
  when?: Record<string, string[]>;
  /** Why it can only be looked at. */
  locked?: string;
}
export interface PanelLink {
  name: string;
  about: string;
  open(): unknown;
}
export type PanelRow = { heading: string } | { field: Field } | { link: PanelLink };

export interface PanelSpec {
  title: string;
  rows: PanelRow[];
  /** Below the title: what's missing or wrong, or "ready…". */
  state?: string;
  /** Shows how to set it up. */
  guide?(): void;
  /** Something to confirm before saving this. */
  check?(changes: Record<string, string | null>): string | null;
  /** Null: forget it. Throws with what's wrong. `done`: that one is saved, whatever happens to the others. Returns what to say. */
  save?(changes: Record<string, string | null>, done: (name: string) => void): Promise<string[] | void>;
  /** How it is now. */
  refresh?(): Promise<PanelSpec | null>;
  /** Where Esc goes. Nothing: back to the conversation. */
  back?(): unknown;
}

export type Stop = { kind: "field"; field: Field } | { kind: "link"; link: PanelLink } | { kind: "save" };

export class Panel {
  private readonly changes = new Map<string, string | null>();
  /** Which of `stops()` the cursor is on. */
  at = 0;
  note: { text: string; bad: boolean } | null = null;
  saving = false;
  /** The next Ctrl+S, or Esc, means it. */
  private sure: "save" | "leave" | null = null;

  constructor(
    public spec: PanelSpec,
    private readonly changed: () => void,
  ) {}

  private get fields(): Field[] {
    return this.spec.rows.flatMap((r) => ("field" in r ? [r.field] : []));
  }

  /** What it would be once saved. "": not set. */
  valueOf(f: Field): string {
    return this.changes.has(f.name) ? (this.changes.get(f.name) ?? "") : f.value;
  }
  isChanged(f: Field): boolean {
    return this.changes.has(f.name);
  }
  get count(): number {
    return Object.keys(this.toSave()).length;
  }
  /** Something for a setting that isn't used anymore, because another one was changed since, isn't saved. */
  private toSave(): Record<string, string | null> {
    return Object.fromEntries([...this.changes].filter(([name]) => this.used(this.fields.find((f) => f.name === name)!)));
  }

  private used(f: Field): boolean {
    const of = (name: string) => {
      const other = this.fields.find((x) => x.name === name);
      return other ? this.valueOf(other) || other.fallback || "" : "";
    };
    return Object.entries(f.when ?? {}).every(([name, some]) => some.includes(of(name)));
  }

  /** What's on screen now. */
  rows(): PanelRow[] {
    return this.spec.rows.filter((r) => !("field" in r) || this.used(r.field));
  }
  /** Where the cursor can be. */
  stops(): Stop[] {
    const rows = this.rows().flatMap((r): Stop[] => ("field" in r ? [{ kind: "field", field: r.field }] : "link" in r ? [{ kind: "link", link: r.link }] : []));
    return this.spec.save && this.fields.some((f) => !f.locked) ? [...rows, { kind: "save" }] : rows;
  }
  get current(): Stop | undefined {
    const stops = this.stops();
    return stops[Math.min(this.at, stops.length - 1)];
  }
  move(by: number): void {
    this.at = Math.max(0, Math.min(this.stops().length - 1, Math.min(this.at, this.stops().length - 1) + by));
    this.changed();
  }
  goTo(name: string): void {
    const at = this.stops().findIndex((s) => s.kind === "field" && s.field.name === name);
    if (at >= 0) this.at = at;
  }

  /** A function key was pressed: to its field, and from there to the next one for that key. False: there's none. */
  press(key: string): boolean {
    const at = this.stops().flatMap((s, i) => (s.kind === "field" && s.field.command && s.field.label === key ? [i] : []));
    if (!at.length) return false;
    this.at = at.find((i) => i > this.at) ?? at[0]!;
    this.changed();
    return true;
  }

  private touched(): void {
    this.note = null;
    this.sure = null;
    this.changed();
  }

  /** "" forgets it. */
  set(f: Field, value: string): void {
    if (f.locked || this.saving) return;
    const clean = value.trim();
    if (f.secret ? !clean && !f.set : clean === f.value) this.changes.delete(f.name);
    else this.changes.set(f.name, clean || null);
    this.touched();
  }
  /** Del, or all of its text taken out. */
  clear(f: Field): void {
    this.set(f, this.clears(f) === "none" ? f.none! : "");
  }
  clears(f: Field): "none" | "default" {
    return f.none && f.fallback && f.fallback !== f.none && this.valueOf(f) !== f.none ? "none" : "default";
  }
  undo(f: Field): void {
    this.changes.delete(f.name);
    this.touched();
  }
  /** The next or previous choice. */
  turn(f: Field, by = 1): void {
    const { choices } = f;
    if (!choices?.length || f.locked) return;
    const now = choices.indexOf(this.valueOf(f) || f.fallback || "");
    this.set(f, choices[now < 0 ? (by > 0 ? 0 : choices.length - 1) : (now + by + choices.length) % choices.length]!);
  }

  async save(): Promise<void> {
    const { save, check } = this.spec;
    const changes = this.toSave();
    if (!save || this.saving) return;
    if (!Object.keys(changes).length) {
      this.note = { text: "Nothing was changed.", bad: false };
      return this.changed();
    }
    const ask = this.sure === "save" ? null : check?.(changes);
    if (ask) {
      this.sure = "save";
      this.note = { text: `${ask} Save again to confirm.`, bad: true };
      return this.changed();
    }
    this.saving = true;
    this.sure = null;
    this.note = null;
    this.changed();
    const done = (name: string) => {
      if (!this.changes.has(name)) return;
      const f = this.fields.find((x) => x.name === name);
      const value = this.changes.get(name);
      if (f && f.secret) f.set = !!value;
      else if (f) f.value = value ?? "";
      this.changes.delete(name);
    };
    try {
      const notes = await save(changes, done);
      for (const name of Object.keys(changes)) done(name);
      this.note = { text: ["Saved.", ...(notes ?? [])].join(" "), bad: false };
    } catch (err) {
      this.note = { text: (err as Error).message, bad: true };
    }
    this.saving = false;
    await this.refresh();
    this.changed();
  }

  /** How it is now, without losing what was changed here. */
  async refresh(): Promise<void> {
    const now = await this.spec.refresh?.().catch(() => null);
    if (!now || this.saving) return;
    const key = (s: PanelSpec) => JSON.stringify([s.title, s.state, s.rows, !!s.guide]);
    if (key(now) === key(this.spec)) return;
    const on = this.current;
    this.spec = this.spec.back ? { ...now, back: this.spec.back } : now;
    for (const name of [...this.changes.keys()]) if (!this.fields.some((f) => f.name === name)) this.changes.delete(name);
    if (on?.kind === "field") this.goTo(on.field.name);
    this.at = Math.max(0, Math.min(this.at, this.stops().length - 1));
    this.changed();
  }

  /** Whether it can be left. Asks once if something isn't saved. */
  mayLeave(): boolean {
    const n = this.count;
    if (!n || this.sure === "leave") return true;
    this.sure = "leave";
    this.note = { text: `${n} change${n === 1 ? " isn't" : "s aren't"} saved yet. Save, or go back again to drop ${n === 1 ? "it" : "them"}.`, bad: true };
    this.changed();
    return false;
  }
}

/** A yes or no: a box to tick. */
export const isSwitch = (f: Field): boolean => f.choices?.length === 2 && f.choices.includes("yes") && f.choices.includes("no");

/** What to show as its value. */
export function shownValue(f: Field, value: string, changed: boolean): string {
  if (f.secret) return changed ? (value ? "•••••• (new)" : "(will be forgotten)") : f.set ? "set (hidden)" : f.required ? "missing" : f.set === undefined ? "type one to change it" : "not set";
  if (isSwitch(f) && (value || f.fallback)) return (value || f.fallback) === "yes" ? "[x]" : "[ ]";
  if (value) return f.choices ? `‹ ${value} ›` : value;
  if (f.fallback) return f.choices ? `‹ ${f.fallback} ›` : `${f.fallback}${f.locked ? "" : " (default)"}`;
  return f.required ? "missing" : f.choices ? "‹ not set ›" : "not set";
}
