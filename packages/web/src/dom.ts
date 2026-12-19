// Small DOM helpers. Text always goes in as text, never as HTML.
type Child = Node | string | null | undefined | false;
type Props = { class?: string; text?: string; on?: Record<string, (e: any) => void>; color?: string; [attribute: string]: unknown };

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = String(v);
    else if (k === "text") el.textContent = String(v);
    else if (k === "color") el.style.color = String(v);
    else if (k === "on") for (const [name, fn] of Object.entries(v as object)) el.addEventListener(name, fn as EventListener);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c) el.append(c);
  return el;
}

/** Makes `parent` contain exactly these nodes, without touching the ones already in place (images don't reload). */
export function sync(parent: Element, nodes: Node[]): void {
  const keep = new Set(nodes);
  for (const n of [...parent.childNodes]) if (!keep.has(n)) n.remove();
  nodes.forEach((n, i) => {
    if (parent.childNodes[i] !== n) parent.insertBefore(n, parent.childNodes[i] ?? null);
  });
}

/** navigator.clipboard only exists on https, and this is plain http inside Pangolin. */
export function copyText(text: string): boolean {
  const t = h("textarea", { class: "offscreen", readonly: true });
  t.value = text;
  document.body.append(t);
  t.select();
  t.setSelectionRange(0, text.length);
  const ok = document.execCommand("copy");
  t.remove();
  return ok;
}
