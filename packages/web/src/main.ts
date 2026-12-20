// /dev/x in the browser, for phones: the terminal's look, with one panel at a time.
// The chat itself (state, commands, suggestions) is the terminal client's ChatModel.
import type { KeyName } from "@devx/protocol";
import { formatBytes, type FileInfo, type GifHit, type Message } from "@devx/protocol";
import { Api, blocksOf, buildItems, parseMarkdown, tableWidth, type Block, type Span, ChatModel, choices, formatTime, gapBefore, gifName, isHeading, linkify, detailLines, outMarks, pageBlocks, people, write, splitCommands, splitNames, userColor, type Choice, type ChoiceChannel, type ConnState, type Item, isSwitch, type Field, type Panel } from "devx/web";
import { copyText, h, sync } from "./dom.js";
import { login } from "./login.js";
import { Socket } from "./socket.js";
import { applyTheme, lastTheme, palette } from "./theme.js";

const root = document.getElementById("app")!;
const VERSION = document.querySelector('meta[name="devx-version"]')?.getAttribute("content") ?? "";
const PICTURE = /^image\/(png|jpeg|gif|webp|avif)$/;
/** Messages by the same person within this time share one name line. */
const GROUP_MS = 5 * 60_000;
const LONG_PRESS_MS = 450;
const wide = matchMedia("(min-width: 760px)");

const stored = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
applyTheme(lastTheme());

// A phone's keyboard covers the page instead of resizing it (iOS): follow what's really visible.
const fit = () => {
  const v = window.visualViewport;
  if (!v || v.scale > 1.01) return;
  root.style.height = `${v.height}px`;
  root.style.transform = v.offsetTop ? `translateY(${v.offsetTop}px)` : "";
};
window.visualViewport?.addEventListener("resize", fit);
window.visualViewport?.addEventListener("scroll", fit);
fit();

const api = new Api(location.origin, undefined, { "x-devx-web": "1" });

async function begin() {
  try {
    await api.me();
  } catch (err) {
    if ((err as { status?: number }).status === 401) return login(root, api);
    // Not reachable yet: the chat shows that, and connects when it can.
  }
  chat();
}

function chat() {
  const socket = new Socket(
    api,
    (m) => {
      if (m.type === "hello" && m.version && m.version !== VERSION) newVersion(m.version);
      const before = model.current;
      model.handleServer(m);
      if (m.type === "hello") fromHash();
      else if (m.type === "conversation" && m.open) show(model.current);
      else if (m.type === "removed" && m.conversationId === before) show(null);
      else if (m.type === "error" && !inChat()) show(model.current);
    },
    (s, detail) => {
      if (s === "signed-out") return void login(root, api, "You were signed out.");
      model.setConn(s, detail);
      if (s === "online" && document.hidden) model.setAway(true);
    },
  );
  const model = new ChatModel({
    api,
    send: (m) => socket.send(m),
    notify: () => {},
    localFiles: false,
    clipboard: false,
    web: true,
    serverUrl: location.origin,
    downloadGiphy: async (id) => {
      const res = await fetch(`/api/gifs/${id}`);
      if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? "Couldn't get that GIF");
      return new Uint8Array(await res.arrayBuffer());
    },
  });
  model.looking = false;

  // ------------------------------------------------------------ where we are
  // "#c12" = conversation 12 is open, nothing = the list. The phone's back button then works by itself.

  const inChat = () => /^#c\d+$/.test(location.hash);
  const looking = () => model.setLooking(!document.hidden && (inChat() || wide.matches));

  const arrive = () => {
    stuck = true;
    hitSeen = null; // a search result goes into view again, instead of the newest message
    looking();
    render();
  };
  const show = (id: number | null) => {
    closeOverlay();
    if (id === null) {
      if (inChat()) {
        if (history.state?.inside) return history.back(); // popstate does the rest
        history.replaceState(null, "", location.pathname);
      }
    } else if (location.hash !== `#c${id}`) {
      if (inChat()) history.replaceState(history.state, "", `#c${id}`);
      else history.pushState({ inside: true }, "", `#c${id}`);
    }
    arrive();
  };
  const fromHash = () => {
    const id = Number(/^#c(\d+)$/.exec(location.hash)?.[1] ?? 0);
    if (id && id !== model.current) {
      if (model.conversation(id)) model.open(id);
      else if (model.current !== null) history.replaceState(history.state, "", `#c${model.current}`);
    }
    arrive();
  };
  window.addEventListener("popstate", () => {
    closeOverlay();
    fromHash();
  });
  const openConversation = (id: number) => {
    model.open(id);
    show(id);
  };

  // ----------------------------------------------------------------- panels

  const key = (text: string, label: string, click: () => void, cls = "") => h("button", { class: `key ${cls}`, type: "button", "aria-label": label, text, on: { click } });

  const find = h("input", { type: "search", placeholder: "find a channel or person", "aria-label": "Find a channel or person", autocapitalize: "none", autocorrect: "off", spellcheck: "false", enterkeyhint: "go" });
  const rows = h("div", { class: "rows" });
  const statusDot = h("span", { text: "●" });
  const statusText = h("span");
  const status = h("button", { class: "status", "aria-label": "Menu", on: { click: () => menu() } }, statusDot, statusText, h("span", { class: "more", text: "[menu]" }));
  const list = h("div", { class: "list" }, h("div", { class: "bar" }, h("h1", { text: "/dev/x" })), h("div", { class: "find" }, ">", find), rows, status);

  const title = h("b");
  const sub = h("span");
  const banner = h("button", { class: "banner", hidden: true });
  /** Over a message that was searched for: back to the results. */
  const hitBar = h("button", { class: "banner", hidden: true, on: { click: () => model.backToResults() } });
  const log = h("div", { class: "log" });
  const down = h("button", { class: "down", hidden: true, text: "↓ latest", on: { click: () => toBottom() } });
  const foot = h("div", { class: "foot" });
  /** What a bot is thinking or writing right now. */
  const live = h("div", { class: "live", hidden: true });
  const suggest = h("div", { class: "suggest", hidden: true });
  /** What function keys do here, to tap. */
  const keysBar = h("div", { class: "keys", hidden: true });
  const input = h("textarea", { rows: 1, "aria-label": "Message", enterkeyhint: "send", autocomplete: "off" });
  const file = h("input", { type: "file", multiple: true, hidden: true });
  const compose = h(
    "div",
    { class: "compose" },
    key("+", "Send a photo or file", () => file.click()),
    key("/", "Commands", () => insert("/")),
    input,
    key("⏎", "Send", () => submit(), "send"),
  );
  // Tapping a button there would take the focus from the input, and the keyboard would jump away.
  for (const el of [compose, suggest, keysBar]) el.addEventListener("mousedown", (e) => e.target !== input && e.preventDefault());
  const main = h(
    "div",
    { class: "chat" },
    h("div", { class: "bar" }, key("‹", "Back to the list", () => show(null), "back"), h("div", { class: "names" }, title, sub), key("⋮", "About this conversation", () => conversationMenu())),
    banner,
    hitBar,
    log,
    down,
    live,
    foot,
    suggest,
    keysBar,
    compose,
    file,
  );
  root.replaceChildren(list, main);

  // ------------------------------------------------------------------- list

  let channels: ChoiceChannel[] = [];
  const found = () => choices(model, channels, find.value.trim());
  const go = (c: Choice) => {
    find.value = "";
    find.blur();
    c.go();
    if (/^c\d/.test(c.key)) show(model.current); // the others open when the server answers
    else render();
  };
  find.addEventListener("focus", () => {
    api.channels().then(
      (r) => {
        channels = r.channels;
        render();
      },
      () => {},
    );
  });
  find.addEventListener("input", () => render());
  find.addEventListener("keydown", (e) => {
    const first = e.key === "Enter" && find.value.trim() ? found()[0] : undefined;
    if (first) go(first);
    if (e.key === "Escape") {
      find.value = "";
      render();
    }
  });

  const DOTS = { online: "●", away: "◐", offline: "○" };
  const PRESENCE = { online: "var(--ok)", away: "var(--warn)", offline: "var(--dim)" };
  function renderList() {
    if (find.value.trim()) {
      const out = found()
        .slice(0, 50)
        .map((c) => h("button", { class: "row", on: { click: () => go(c) } }, h("span", { class: "name", text: c.label }), h("span", { class: "hint", text: c.hint })));
      return rows.replaceChildren(...(out.length ? out : [h("div", { class: "row dim", text: "No matches" })]));
    }
    const persons = people(model);
    const online = persons.filter((p) => p.presence !== "offline").length;
    rows.replaceChildren(
      ...[...model.convs.filter((c) => c.type !== "dm"), ...persons].flatMap((x) => {
        const p = "presence" in x ? x : null;
        const c = "presence" in x ? x.dm : x;
        const icon = p ? DOTS[p.presence] : c?.parentId ? (c.connector?.pinned ? "★" : "↳") : c?.type === "channel" ? "#" : "◆";
        const color = p ? PRESENCE[p.presence] : c?.type === "channel" ? "var(--channel)" : "var(--group)";
        const mention = !!c && model.mentioned.has(c.id);
        const cls = ["row", c?.parentId && "thread", c?.unread && "unread", (c?.notify === "mute" || p?.presence === "offline") && "muted", c && c.id === model.current && wide.matches && "active"].filter(Boolean).join(" ");
        const head = p && p === persons[0] ? [h("div", { class: "heading", text: `People, ${online} online` })] : [];
        const row = h(
          "button",
          { class: cls, on: { click: () => (c ? openConversation(c.id) : go({ key: "", label: "", hint: "", go: () => p && write(model, p) })) } },
          h("span", { class: "icon", text: icon, color }),
          h("span", { class: "name", text: p ? `@${p.name}` : (c?.name ?? "?") }),
          p?.bot && h("span", { class: "hint", text: "bot" }),
          c?.unread ? h("span", { class: `badge${mention ? " mention" : ""}`, text: `(${mention ? "@" : ""}${c.unread})` }) : c?.notify === "mute" && h("span", { class: "hint", text: "muted" }),
        );
        return [...head, row];
      }),
    );
  }

  // --------------------------------------------------------------- messages

  /** What's on screen, by item, so that only what changed is drawn again. */
  let drawn = new Map<string, { sig: string; node: HTMLElement }>();
  let drawnFor: number | null = null;
  /** At the newest message: stay there when something is added. */
  let stuck = true;

  const toBottom = () => {
    stuck = true;
    log.scrollTop = log.scrollHeight;
    down.hidden = true;
  };
  log.addEventListener(
    "scroll",
    () => {
      stuck = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
      down.hidden = stuck;
      if (log.scrollTop < 400 && model.current !== null && log.clientHeight) void model.loadOlder(model.current);
    },
    { passive: true },
  );
  // Pictures load later, and the keyboard comes and goes.
  new ResizeObserver(() => stuck && toBottom()).observe(log);
  log.addEventListener("load", () => stuck && toBottom(), true);

  /** Links become links; `plain` makes the rest. */
  const linked = (body: string, plain: (t: string) => Node[] = (t) => [document.createTextNode(t)], links?: string[]): Node[] =>
    linkify(body, links).flatMap((part): Node[] => (part.url ? [h("a", { href: part.url, ...(/^https?:/i.test(part.url) ? { target: "_blank" } : {}) /* others open a program: no empty tab */, rel: "noreferrer noopener", text: part.text })] : plain(part.text)));
  const text = (body: string): Node[] =>
    linked(body, names);

  const names = (t: string): Node[] =>
    splitNames(t, model.users).map((p) => (p.who === model.me ? h("mark", { text: p.text }) : p.who ? h("span", { class: "at", text: p.text }) : document.createTextNode(p.text)));
  const span = (s: Span, plain = false): Node => {
    const inner: (Node | string)[] = s.url ? [h("a", { href: s.url, target: "_blank", rel: "noreferrer noopener", text: s.text })] : s.code || s.dim || plain ? [s.text] : names(s.text);
    const look = s.code ? h("code", {}, ...inner) : s.dim ? h("span", { class: "dim" }, ...inner) : h("span", {}, ...inner);
    const italic = s.italic ? h("em", {}, look) : look;
    return s.bold ? h("strong", {}, italic) : italic;
  };
  const copyButton = (t: string) =>
    h("button", { class: "copy", type: "button", text: "copy", on: { click: (e: Event) => ((e.currentTarget as HTMLElement).textContent = copyText(t) ? "copied" : "didn't work") } });
  /** A message's formatting. Only text and these elements: nothing in it is ever HTML. `plain`: an @name in it calls nobody. */
  const block = (b: Block, plain = false): HTMLElement => {
    const look = (s: Span) => span(s, plain);
    switch (b.kind) {
      case "code":
        return h("div", { class: "code" }, b.lang && h("div", { class: "dim", text: b.lang }), copyButton(b.text), h("pre", { text: b.text }));
      case "rule":
        return h("hr", {});
      case "item": {
        const el = h("div", { class: "md-item" }, h("span", { text: b.mark }), h("div", {}, ...b.spans.map(look)));
        el.style.paddingLeft = `${b.indent}ch`;
        return el;
      }
      case "table":
        return h(
          "div",
          { class: `table${tableWidth(b) > 38 ? " wide" : ""}` },
          h(
            "table",
            {},
            h("thead", {}, h("tr", {}, ...b.head.map((c, i) => h("th", { class: b.right[i] ? "right" : "" }, ...c.map(look))))),
            h("tbody", {}, ...b.rows.map((r) => h("tr", {}, ...r.map((c, i) => h("td", { class: b.right[i] ? "right" : "" }, h("b", { class: "col", text: `${b.head[i]!.map((s) => s.text).join("")}: ` }), ...c.map(look)))))),
          ),
        );
      default:
        return h("div", { class: `md-${b.kind}` }, ...(b.spans.length ? b.spans.map(look) : [h("br", {})]));
    }
  };

  const command = (t: string) =>
    h("button", { class: "cmd", type: "button", text: t, on: { click: () => insert(/ yes$/.test(t) ? t : `${t} `) } });
  /** Text of ours, with its commands as buttons. */
  const commands = (t: string): Node[] =>
    t.split(/(\/[a-z][a-z0-9]* yes\b)/).flatMap((p): Node[] => (/^\/\w+ yes$/.test(p) ? [command(p)] : splitCommands(p, model.pluginNames).map((s) => (s.command ? command(s.text) : document.createTextNode(s.text)))));
  const note = (t: string): Node[] => [document.createTextNode("» "), ...commands(t)];

  const fileNode = (f: FileInfo): HTMLElement => {
    if (f.expired) return h("div", { class: "file dim", text: `📎 ${f.name} (${formatBytes(f.size)}), expired` });
    const src = new URL(f.url, location.origin).pathname; // always this server
    if (PICTURE.test(f.contentType)) return h("button", { class: "pic", type: "button", on: { click: () => picture(f.name, src) } }, h("img", { src, alt: f.name }));
    const link = h("div", { class: "file" }, "📎 ", h("a", { href: src, target: "_blank", rel: "noopener", text: f.name }), h("span", { class: "dim", text: ` (${formatBytes(f.size)})` }));
    if (/^video\//.test(f.contentType)) return h("div", {}, h("video", { src, controls: true, playsinline: true, preload: "metadata" }), link);
    if (/^audio\//.test(f.contentType)) return h("div", {}, h("audio", { src, controls: true, preload: "none" }), link);
    return link;
  };

  /** `n`: its number, while a command that takes one is typed. */
  function draw(item: Item, more: boolean, n?: number): HTMLElement {
    switch (item.kind) {
      case "day":
        return h("div", { class: "day", text: item.label });
      case "marker":
        return h("div", { class: "day new", text: "new" });
      case "notice":
        return h(
          "div",
          { class: `note ${item.n.tone}` },
          ...(item.n.tone === "answer"
              ? ["» ", ...linked(item.n.text, undefined, item.n.links)]
              : note(item.n.text)),
        );
      case "msg": {
        const m = item.m;
        const out = outMarks(m);
        const above = detailLines(m);
        const blocks = blocksOf(m, model.bots);
        const plain = !!m.plugin || !!m.out || !!m.outside; // an @name in it calls nobody
        if (m.kind === "system") return h("div", { class: "sys", text: `${formatTime(m.createdAt)} · ${m.body}` });
        const who = h(
          "div",
          { class: "who" },
          h("b", { text: m.username, color: userColor(m.username, palette(model.colors)) }),
          model.bots.has(m.username) && h("span", { text: "bot" }),
          h("span", { text: formatTime(m.createdAt) }),
        );
        const node = h(
          "div",
          { class: `msg${more ? " more" : ""}` },
          !more && who,
          n !== undefined && h("b", { class: "num", text: String(n) }),
          above && h("div", { class: "above" }, above.title && h("b", { text: above.title }), ...above.rest.map((l) => h("div", { class: "dim", text: l }))),
          m.file && m.team && h("div", { class: "body" }, h("span", { class: "team", text: "team only:" })),
          m.file ? fileNode(m.file) : h("div", { class: "body" }, out && h("span", { class: out.team ? "team" : "to", text: out.to }), ...(blocks ? blocks.map((b) => block(b, plain)) : plain ? linked(m.body, undefined, m.links) : text(m.body)), out?.state && h("span", { class: out.failed ? "failed" : "dim", text: out.state }), m.plugin && h("span", { class: "dim", text: ` ✓ ${m.plugin}` }), !m.plugin && !m.out && m.editedAt && h("span", { class: "dim", text: " (edited)" })),
          !!m.threadId && h("button", { class: "cmd", type: "button", text: "open", on: { click: () => void model.openThread(m.threadId!) } }),
        );
        onLongPress(node, () => messageMenu(m.id));
        return node;
      }
    }
  }

  /** The search result that was brought into view already. */
  let hitSeen: unknown = null;
  /** Numbers are next to the messages. */
  let numbered = false;

  function renderMessages() {
    const id = model.current;
    if (id !== drawnFor) {
      drawn = new Map();
      drawnFor = id;
      stuck = true;
    }
    const next = new Map<string, { sig: string; node: HTMLElement }>();
    const numbers = model.numbers(input.value);
    numbered = !!numbers;
    let prev: Message | null = null;
    for (const item of buildItems(model, id)) {
      let more = false;
      if (item.kind === "msg") {
        const m = item.m;
        more = !!prev && prev.kind !== "system" && m.kind !== "system" && prev.username === m.username && Date.parse(m.createdAt) - Date.parse(prev.createdAt) < GROUP_MS;
        prev = m;
      } else prev = null;
      const n = item.kind === "msg" ? numbers?.get(item.m.id) : undefined;
      const sig = JSON.stringify([item, more, n, model.colors.users, item.kind === "msg" && [formatTime(item.m.createdAt), model.bots.has(item.m.username)]]);
      const had = drawn.get(item.key);
      next.set(item.key, had?.sig === sig ? had : { sig, node: draw(item, more, n) });
    }
    drawn = next;
    const nodes: HTMLElement[] = [...next.values()].map((d) => d.node);
    // When older messages come in above, what's being read stays in place.
    const anchor = stuck ? undefined : nodes.find((n) => n.parentNode === log && n.offsetTop + n.offsetHeight > log.scrollTop + log.offsetTop);
    const at = anchor?.getBoundingClientRect().top ?? 0;
    if (!nodes.length) nodes.push(h("div", { class: "dim", text: id === null ? (model.me ? "No conversations." : "Connecting…") : model.isLoaded(id) ? "No messages yet. Say hi 👋" : "Loading…" }));
    sync(log, nodes);
    for (const n of nodes) n.classList.remove("hit");
    const target = model.hit?.ready && model.hit.conversationId === id ? next.get(`m${model.hit.messageId}`)?.node : undefined;
    target?.classList.add("hit");
    if (target && hitSeen !== model.hit) {
      hitSeen = model.hit;
      stuck = false;
      target.scrollIntoView({ block: "center" });
    } else if (stuck) toBottom();
    else if (anchor) log.scrollTop += anchor.getBoundingClientRect().top - at;
  }

  // ------------------------------------------------------------------ typing

  const drafts = new Map<number, string>();
  let draftOf: number | null = null;
  let uploading = "";
  /** Esc twice clears the input. */
  let escAt = -1000;
  const grow = () => {
    input.style.height = "44px";
    input.style.height = `${Math.max(44, Math.min(input.scrollHeight, window.innerHeight * 0.3))}px`; // 0 while hidden
  };
  const setInput = (v: string, focus = true) => {
    input.value = v;
    if (focus) {
      input.focus();
      input.setSelectionRange(v.length, v.length);
    }
    grow();
    renderSuggestions();
  };
  /** Puts a command in the input. The "/" button leaves what's there alone. */
  const insert = (t: string) => complete(input.value && t === "/" ? input.value : t);
  /** The same as typing it. */
  const complete = (v: string) => {
    setInput(v);
    model.typed(v);
  };

  function renderSuggestions() {
    const v = input.value;
    if (numbered || model.numbers(v)) renderMessages();
    const { word, items } = v && !v.includes("\n") ? model.suggest(v) : { word: "", items: [] };
    suggest.hidden = !items.length;
    suggest.replaceChildren(
      ...items.slice(0, 60).map((s) => h("button", { type: "button", on: { click: () => complete(v.slice(0, v.length - word.length) + s.insert) } }, h("b", { text: s.label }), h("span", { text: s.hint }))),
    );
  }

  const submit = () => {
    const v = input.value;
    if (model.asking) {
      setInput("");
      return void model.submit(v); // empty: cancels
    }
    if (!v.trim()) return;
    if (model.panel && !model.panel.mayLeave()) return; // it says what isn't saved yet
    runTyped(v, true);
  };
  /** `typed`: it's in the input, which is emptied once it's on its way. */
  const runTyped = (v: string, typed = false) => {
    stuck = true;
    const cmd = /^\/(\w+)/.exec(v.trim())?.[1]?.toLowerCase() ?? "";
    const local: Record<string, () => void> = {
      upload: () => file.click(),
      up: () => file.click(),
      paste: () => file.click(),
      logout: signOut,
      quit: () => model.say("Just close the app. To sign out of this device: /logout"),
    };
    if (Object.hasOwn(local, cmd)) {
      leavePage();
      if (typed) setInput("");
      return local[cmd]!();
    }
    if (model.conn.state !== "online") leavePage(); // it would cover what's said now
    if (model.conn.state !== "online") return model.say(typed ? "Not connected. Your message is still in the input." : "Not connected.", "error");
    if (typed) setInput("");
    void model.submit(v);
  };
  input.addEventListener("input", () => {
    grow();
    model.typed(input.value);
    renderSuggestions();
    renderFoot();
  });
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    } else if (e.key === "Tab" && !suggest.hidden && !e.shiftKey) {
      e.preventDefault();
      (suggest.firstElementChild as HTMLElement | null)?.click();
    } else if (model.page && (e.key === "PageUp" || e.key === "PageDown" || (!input.value && (e.key === "ArrowUp" || e.key === "ArrowDown")))) {
      e.preventDefault();
      scrollPage(e.key);
    } else if (e.key === "Escape" && model.page) {
      if (suggest.hidden) leavePage();
      else suggest.hidden = true;
    } else if (e.key === "Escape") {
      if (model.asking) return model.cancelAsking();
      if (model.hit) return model.backToResults();
      model.hideNotes();
      if (e.timeStamp - escAt < 700) setInput("", false);
      escAt = e.timeStamp;
    }
  });
  input.addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.files ?? [])];
    if (!files.length) return;
    e.preventDefault();
    void uploadAll(files);
  });
  file.addEventListener("change", () => {
    const files = [...(file.files ?? [])];
    file.value = "";
    void uploadAll(files);
  });

  const upload = (conversationId: number, f: File) =>
    new Promise<void>((resolve, reject) => {
      const x = new XMLHttpRequest(); // fetch can't tell how far an upload is
      x.open("POST", `/upload?${new URLSearchParams({ conversation: String(conversationId), name: f.name || "photo.jpg" })}`);
      x.setRequestHeader("content-type", "application/octet-stream");
      x.upload.onprogress = (p) => {
        uploading = `sending ${f.name || "photo"} ${p.total ? Math.round((p.loaded / p.total) * 100) : 0}%`;
        renderFoot();
      };
      x.onload = () => {
        if (x.status === 200) return resolve();
        let why = `HTTP ${x.status}`;
        try {
          why = (JSON.parse(x.responseText) as { error?: string }).error ?? why;
        } catch {
          /* not JSON */
        }
        reject(new Error(why));
      };
      x.onerror = () => reject(new Error("the connection was lost, or the file is too large"));
      x.send(f);
    });
  async function uploadAll(files: File[]) {
    const id = model.current;
    if (id === null) return;
    stuck = true;
    for (const f of files) {
      try {
        await upload(id, f);
      } catch (err) {
        model.say(`Couldn't send ${f.name}: ${(err as Error).message}`, "error", id);
      }
    }
    uploading = "";
    renderFoot();
  }

  // ------------------------------------------------------------------ on top

  let overlay: HTMLElement | null = null;
  function closeOverlay() {
    overlay?.remove();
    overlay = null;
  }
  const cover = (cls: string, ...children: HTMLElement[]) => {
    closeOverlay();
    input.blur();
    const el = h("div", { class: `over ${cls}`, on: { click: (e: Event) => e.target === el && closeOverlay() } }, ...children);
    root.append((overlay = el));
  };
  type Action = [label: string, run: () => void, cls?: string];
  const sheet = (about: string, actions: (Action | false | undefined | null)[]) =>
    cover(
      "",
      h(
        "div",
        { class: "sheet", role: "dialog" },
        h("p", { text: about }),
        ...actions
          .filter((a): a is Action => !!a)
          .map(([label, act, cls]) =>
            h("button", {
              class: cls ?? "",
              type: "button",
              text: label,
              on: {
                click: () => {
                  closeOverlay();
                  act();
                },
              },
            }),
          ),
        h("button", { class: "dim", type: "button", text: "Cancel", on: { click: closeOverlay } }),
      ),
    );

  const prefill = (t: string) => {
    show(model.current);
    renderNow(); // so that the draft of this conversation doesn't replace it
    setInput(t);
  };
  const run = (t: string) => {
    show(model.current);
    void model.submit(t);
  };
  const menu = () =>
    sheet(`${model.me || "not connected"} · /dev/x ${VERSION}`, [
      ["New private chat", () => prefill("/dm @")],
      ["New group", () => prefill("/groups create ")],
      ["New channel", () => prefill("/channels create #")],
      ["Color theme", () => prefill("/theme ")],
      ["All commands", () => run("/help")],
      ["Sign out", signOut, "bad"],
    ]);
  const conversationMenu = () => {
    const c = model.conversation();
    if (!c) return;
    const label = model.label(c);
    sheet([label, c.topic].filter(Boolean).join("\n"), [
      ["Who's here", () => run("/who")],
      c.type !== "dm" && ["New thread", () => prefill("/threads create ")],
      c.type !== "dm" && ["Threads", () => run("/threads")],
      !!c.parentId && !c.archived && ["Archive this thread", () => run("/threads archive")],
      ["Search messages", () => prefill("/search ")],
      c.type !== "dm" && ["Invite someone", () => prefill("/invite @")],
      [c.notify === "mute" ? "Unmute" : "Mute", () => run(c.notify === "mute" ? "/unmute" : "/mute")],
      c.type !== "dm" && ["Leave", () => sheet(`Leave ${label}?`, [["Leave", () => run("/leave"), "bad"]]), "bad"],
    ]);
  };
  const messageMenu = (id: number) => {
    const m = model.messages.get(model.current ?? -1)?.find((x) => x.id === id);
    if (!m) return;
    const what = m.file ? `📎 ${m.file.name}` : m.body;
    sheet(`${m.username}: ${what.length > 140 ? `${what.slice(0, 139)}…` : what}`, [
      !m.file && ["Copy text", () => copyText(m.body) || model.say("Couldn't copy that", "error")],
      m.username !== model.me && !m.outside && model.conversation()?.type !== "dm" && [`Mention @${m.username}`, () => setInput(`${input.value}${input.value && !/\s$/.test(input.value) ? " " : ""}@${m.username} `)],
      !m.file && !m.plugin && !m.out && m.username === model.me && ["Edit", () => model.startEdit(id)],
      model.isAdmin && ["Delete for everyone", () => sheet("Delete this message for everyone? It can't be undone.", [["Delete", () => model.deleteMessage(id), "bad"]]), "bad"],
    ]);
  };
  const picture = (name: string, src: string) =>
    cover(
      "full",
      h("div", { class: "bar" }, h("span", { text: name }), h("a", { class: "key", href: src, download: name, "aria-label": "Download", text: "⤓" }), key("✕", "Close", closeOverlay)),
      h("div", { class: "zoom", on: { click: closeOverlay } }, h("img", { src, alt: name })),
    );
  const chooseGif = ({ query, gifs, conversationId }: { query: string; gifs: GifHit[]; conversationId: number }) => {
    const pick = (g: GifHit) => {
      closeOverlay();
      model.sendGif(conversationId, g.id, gifName(g.title, g.id)).catch((err: Error) => model.say(err.message, "error"));
    };
    cover(
      "",
      h(
        "div",
        { class: "sheet", role: "dialog" },
        h("p", { text: `GIFs for “${query}” (from GIPHY)` }),
        h("div", { class: "gifs" }, ...gifs.map((g) => h("button", { type: "button", "aria-label": g.title, on: { click: () => pick(g) } }, h("img", { src: `/api/gifs/${g.id}?size=preview`, alt: g.title, loading: "lazy" })))),
        h("button", { class: "dim", type: "button", text: "Cancel", on: { click: closeOverlay } }),
      ),
    );
  };

  /** A page of its own over the conversation: lists, help, plugins' longer answers and /changelog. The input below it stays. */
  const pageTitle = h("b");
  const pageWhere = h("span");
  const pageText = h("div", { class: "text", tabindex: "-1" });
  const pageBox = h("div", { class: "page", hidden: true, role: "region" }, h("div", { class: "bar" }, key("‹", "Close", () => leavePage(), "back"), h("div", { class: "names" }, pageTitle, pageWhere)), pageText);
  /** Settings: a form in the same place. */
  const panelRows = h("div", { class: "rows" });
  const panelState = h("p");
  const panelNote = h("p", { role: "status" });
  const panelSave = h("button", { class: "go main", type: "submit", text: "Save" });
  const panelGuide = h("button", { class: "go", type: "button", text: "How to set it up", on: { click: () => model.panel?.spec.guide && model.openLink(() => model.panel!.spec.guide!()) } });
  const panelForm = h("form", { class: "text panel", hidden: true, on: { submit: (e: Event) => (e.preventDefault(), void model.panel?.save()) } }, panelState, panelGuide, panelRows, panelNote, panelSave);
  pageBox.append(panelForm);
  main.append(pageBox);
  pageBox.addEventListener("keydown", (e) => {
    if (e.key === "Escape") leavePage();
    else if (e.key === "s" && (e.ctrlKey || e.metaKey) && model.panel) {
      e.preventDefault();
      void model.panel.save();
    }
  });
  // It ends where the input and its suggestions begin.
  const fitPage = () => (pageBox.style.bottom = `${compose.offsetHeight + suggest.offsetHeight}px`);
  const under = new ResizeObserver(fitPage);
  under.observe(compose);
  under.observe(suggest);
  function leavePage() {
    if (model.panel) model.leavePanel();
    else if (model.page) model.closePage();
  }
  function scrollPage(k: string) {
    const step = k.startsWith("Arrow") ? 40 : pageText.clientHeight - 40;
    pageText.scrollBy({ top: k.endsWith("Up") ? -step : step });
  }
  /** The /connectors setup that was shown last, and how far it was read: it closes for every command that's sent, and goes on there. */
  let pageSetup: number | undefined;
  let pageTop = 0;
  /** Its rows as they are on screen: one that's being typed in stays the same element. */
  const panelNodes = new Map<string, { el: HTMLElement; show(): void }>();
  let panelShown: Panel | null = null;
  function fieldNode(name: string): { el: HTMLElement; show(): void } {
    const field = (): Field => model.panel!.spec.rows.flatMap((r) => ("field" in r && r.field.name === name ? [r.field] : []))[0]!;
    const f = field();
    const id = `set-${name}`;
    const about = h("small", { text: `${f.about}${f.locked ? ` (${f.locked})` : ""}` });
    const on = (read: () => string) => () => model.panel?.set(field(), read());
    if (isSwitch(f) && (f.value || f.fallback)) {
      const box = h("input", { id, type: "checkbox", disabled: !!f.locked, on: { change: () => model.panel?.set(field(), box.checked ? "yes" : "no") } });
      return { el: h("label", { class: "field switch" }, box, h("span", {}, h("b", { text: f.label ?? name }), about)), show: () => (box.checked = (model.panel!.valueOf(field()) || field().fallback) === "yes") };
    }
    if (f.choices) {
      const pick = h("select", { id, disabled: !!f.locked }, ...(f.value || f.fallback ? [] : [h("option", { value: "", text: "not set" })]), ...f.choices.map((c) => h("option", { value: c, text: c })));
      pick.addEventListener("change", on(() => pick.value));
      return { el: h("label", { class: "field" }, h("b", { text: f.label ?? name }), pick, about), show: () => (pick.value = model.panel!.valueOf(field()) || field().fallback || "") };
    }
    const text = h("input", { id, type: f.secret ? "password" : "text", disabled: !!f.locked, autocomplete: f.secret ? "new-password" : "off", autocapitalize: "none", autocorrect: "off", spellcheck: "false" });
    text.addEventListener("input", on(() => text.value));
    const forget = f.secret
      ? h("button", { class: "forget", type: "button", text: "forget it", on: { click: () => ((text.value = ""), model.panel?.set(field(), "")) } })
      : f.none && f.fallback && !f.locked
        ? h("button", { class: "forget", type: "button", on: { click: () => (model.panel?.clear(field()), (text.value = model.panel!.valueOf(field()))) } })
        : null;
    const show = () => {
      const now = field();
      const value = model.panel!.valueOf(now);
      if (document.activeElement !== text || (now.secret && !value)) text.value = value;
      const gone = now.secret && model.panel!.isChanged(now) && !value;
      text.placeholder = gone ? "will be forgotten" : now.secret && now.set ? "set (hidden). Type to replace it" : now.fallback ? `${now.fallback}${now.locked ? "" : " (default)"}` : now.required ? "missing" : now.example ? `like ${now.example}` : now.secret && now.set === undefined ? "type one to change it" : "not set";
      if (forget && now.secret) forget.hidden = !now.set || gone || false;
      else if (forget) {
        forget.textContent = model.panel!.clears(now) === "none" ? "clear it" : "back to the default";
        forget.hidden = !value && now.fallback === now.none;
      }
    };
    // Emptied again: that's not a wish to forget the one there is
    if (f.secret) text.addEventListener("input", () => !text.value && model.panel?.undo(field()));
    return { el: h("div", { class: "field" }, h("label", { for: id }, h("b", { text: f.label ?? name })), text, forget, about), show };
  }
  function renderPanel() {
    const { panel } = model;
    panelForm.hidden = !panel;
    pageText.hidden = !!panel;
    if (!panel) {
      panelShown = null;
      panelNodes.clear();
      return panelRows.replaceChildren(); // nothing typed stays behind
    }
    if (panel !== panelShown) {
      panelShown = panel;
      panelNodes.clear();
      panelRows.replaceChildren();
      panelForm.scrollTop = 0;
    }
    const { spec } = panel;
    main.classList.add("paged");
    pageBox.hidden = false;
    pageTitle.textContent = spec.title;
    pageWhere.textContent = "";
    panelState.hidden = !spec.state;
    panelState.textContent = spec.state ?? "";
    panelState.className = spec.state?.startsWith("ready") ? "online" : "connecting";
    panelGuide.hidden = !spec.guide;
    const nodes = panel.rows().map((r) => {
      if ("field" in r) {
        // Another kind of field now, after a choice above it: drawn again
        const key = JSON.stringify([r.field.name, r.field.choices, r.field.about, r.field.locked, !!(r.field.value || r.field.fallback) && !!r.field.choices]);
        let node = panelNodes.get(key);
        if (!node) panelNodes.set(key, (node = fieldNode(r.field.name)));
        node.show();
        node.el.classList.toggle("changed", panel.isChanged(r.field));
        return node.el;
      }
      const key = "heading" in r ? `# ${r.heading}` : `> ${r.link.name} ${r.link.about}`;
      let node = panelNodes.get(key);
      if (!node) panelNodes.set(key, (node = { show: () => {}, el: "heading" in r ? h("h2", { text: r.heading }) : h("button", { class: "link", type: "button", on: { click: () => model.openLink(() => r.link.open()) } }, h("b", { text: `${r.link.name} ›` }), h("small", { text: r.link.about })) }));
      return node.el;
    });
    sync(panelRows, nodes);
    panelNote.hidden = !panel.note && !panel.saving;
    panelNote.textContent = panel.saving ? "Saving…" : (panel.note?.text ?? "");
    panelNote.className = panel.note?.bad ? "connecting" : "online";
    panelSave.hidden = !panel.stops().some((s) => s.kind === "save");
    panelSave.disabled = panel.saving || !panel.count;
    panelSave.textContent = panel.count ? `Save ${panel.count} change${panel.count === 1 ? "" : "s"}` : "Save";
    fitPage();
  }

  function renderPage() {
    const { page } = model;
    if (pageSetup !== undefined && !pageBox.hidden) pageTop = pageText.scrollTop;
    main.classList.toggle("paged", !!page);
    pageBox.hidden = !page;
    if (!page) return pageText.replaceChildren();
    const c = model.conversation();
    pageTitle.textContent = page.title;
    pageWhere.textContent = c ? `over ${model.label(c)}` : "";
    const body =
      "text" in page && page.rows
        ? page.rows.map((r, i, all) => (typeof r === "string" ? h("h2", { text: r }) : h("div", { class: `help${gapBefore(all, i) ? " gap" : ""}${r[0].startsWith(" ") ? " part" : ""}` }, h("span", {}, ...commands(r[0])), h("span", { class: "dim", text: r[1] }))))
        : "text" in page
        ? page.text.split("\n").map((l) => (!page.answer && isHeading(l) ? h("h2", { text: l }) : h("div", { class: "line" }, ...linked(l, page.answer ? undefined : commands, page.links))))
        : "formatted" in page
          ? [h("div", { class: "body" }, ...(parseMarkdown(page.formatted, true) ?? []).map((b) => block(b)))]
          : pageBlocks(page.markdown).map((b) => h(b.kind === "heading" ? "h2" : "p", { class: b.kind, text: b.text }));
    const same = page.setup !== undefined && page.setup === pageSetup;
    pageSetup = page.setup;
    pageText.replaceChildren(...(page.state ? [h("p", { class: page.state.startsWith("ready") ? "online" : "connecting", text: page.state })] : []), ...(page.hint ? [h("p", { class: "dim" }, ...commands(page.hint))] : []), ...(page.fill ? [h("button", { class: "go", type: "button", text: "Fill it in", on: { click: () => page.fill!() } })] : []), ...body);
    pageText.scrollTop = same ? pageTop : 0;
    fitPage();
    if (same) return;
    // On a phone the keyboard would cover most of it. With a real one, go on typing.
    if (window.matchMedia("(pointer: fine)").matches) input.focus();
    else input.blur();
  }

  /** What /search found. Choosing one goes to that message. */
  function showResults() {
    const pick = (i: number) => {
      closeOverlay();
      const id = model.results?.hits[i]?.message.conversationId;
      void model.openHit(i).then(() => model.current === id && model.hit && show(id));
    };
    const buttons = model.results!.hits.map((r, i) => {
      const { where, when, who } = model.hitLabel(r);
      const found = r.snippet.split(/(\u0001[^\u0002]*\u0002)/).map((p) => (p.startsWith("\u0001") ? h("mark", { text: p.slice(1, -1) }) : p)); // the matches are marked like this
      return h("button", { class: "result", type: "button", on: { click: () => pick(i) } }, h("span", { class: "dim", text: `${where} · ${when}` }), h("b", { text: who, color: userColor(who, palette(model.colors)) }), h("span", {}, ...found));
    });
    const close = () => {
      closeOverlay();
      model.closeResults();
      if (model.current !== null && inChat()) show(model.current);
    };
    const box = h("div", { class: "sheet", role: "dialog" }, h("p", { text: model.resultsTitle() }), ...buttons, h("button", { class: "dim", type: "button", text: "Close", on: { click: close } }));
    cover("", box);
    box.addEventListener("keydown", (e) => {
      if (e.key === "Escape") return close();
      const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
      if (!step) return;
      e.preventDefault();
      buttons[Math.max(0, Math.min(buttons.length - 1, buttons.indexOf(document.activeElement as HTMLButtonElement) + step))]!.focus();
    });
    buttons[model.results!.index]?.focus();
  }

  function onLongPress(node: HTMLElement, fn: () => void) {
    let timer = 0;
    let at = { x: 0, y: 0 };
    let fired = false;
    const stop = () => clearTimeout(timer);
    node.addEventListener("pointerdown", (e) => {
      fired = false;
      stop();
      if (e.pointerType === "mouse") return;
      at = { x: e.clientX, y: e.clientY };
      timer = window.setTimeout(() => {
        fired = true;
        navigator.vibrate?.(15);
        fn();
      }, LONG_PRESS_MS);
    });
    node.addEventListener("pointermove", (e) => {
      if (Math.hypot(e.clientX - at.x, e.clientY - at.y) > 10) stop();
    });
    for (const n of ["pointerup", "pointercancel", "pointerleave"]) node.addEventListener(n, stop);
    // The finger lifting afterwards must not also open the picture or link.
    node.addEventListener(
      "click",
      (e) => {
        if (!fired) return;
        fired = false;
        e.preventDefault();
        e.stopPropagation();
      },
      true,
    );
    node.addEventListener("contextmenu", (e) => {
      if ((e.target as Element).closest("a") && !fired) return; // a right-click on a link is the browser's
      e.preventDefault();
      stop();
      if (!fired) fn();
      fired = true;
    });
  }

  function signOut() {
    sheet("Sign out of this device?", [
      [
        "Sign out",
        () =>
          api.logout().then(
            () => location.replace("/webapp"),
            (err: Error) => model.say(`Couldn't sign out: ${err.message}`, "error"),
          ),
        "bad",
      ],
    ]);
  }

  // -------------------------------------------------------------- everything

  let update = "";
  function newVersion(v: string) {
    // The server was updated, and this page is the old one. Reload once per version; if that doesn't help, offer it.
    if (stored("reloaded-for") !== v && !input.value && !overlay && !model.page && !model.panel) {
      try {
        localStorage.setItem("reloaded-for", v);
        return location.reload();
      } catch {
        /* private mode */
      }
    }
    update = v;
  }

  const CONN: Record<ConnState, string> = { online: "connected", connecting: "connecting…", offline: "offline", "signed-out": "signed out" };
  const press = (key: KeyName) => model.pressKey(key, input.value, (command) => runTyped(command));
  const onFunctionKey = (e: KeyboardEvent) => {
    if (!root.contains(main)) return document.removeEventListener("keydown", onFunctionKey); // signed out
    if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || model.panel || !inChat() && !wide.matches) return;
    const k = model.keysHere().find((x) => x.key === e.key);
    if (!k) return; // the browser's own
    e.preventDefault();
    press(k.key);
  };
  document.addEventListener("keydown", onFunctionKey);
  let keysShown = "";
  function renderKeys() {
    const keys = model.panel || model.page || model.asking || model.hit ? [] : model.keyHints();
    const now = JSON.stringify(keys);
    if (now === keysShown) return;
    keysShown = now;
    keysBar.hidden = !keys.length;
    keysBar.replaceChildren(...keys.map((k) => h("button", { type: "button", title: k.key, on: { click: () => press(k.key) } }, h("span", { class: "dim", text: k.key }), k.label)));
  }

  function renderFoot() {
    const now = model.progressIn(model.current);
    const text = now.map((p) => `${p.username}: ${p.text}`).join("\n");
    live.classList.toggle("writing", now.some((p) => p.writing));
    if (live.textContent !== text) {
      live.hidden = !text;
      live.textContent = text;
      live.scrollTop = live.scrollHeight;
    }
    const aim = model.aim(input.value);
    foot.classList.toggle("out", !!aim?.out);
    const busy = model.activity(model.current);
    foot.textContent = aim?.plain ? [aim.text, uploading || busy].filter(Boolean).join(" · ") : uploading || aim?.text || busy;
  }
  let theme: unknown;
  function renderNow() {
    if (!root.contains(main)) return; // signed out
    if (model.me && theme !== model.colors) applyTheme((theme = model.colors) as typeof model.colors);
    // A secret is hidden while it's typed, and never left in the input or kept as a draft.
    if (input.classList.contains("secret") && !model.asking) setInput("", false);
    input.classList.toggle("secret", !!model.asking);
    if (draftOf !== model.current) {
      if (draftOf !== null) drafts.set(draftOf, input.value);
      draftOf = model.current;
      setInput(drafts.get(draftOf ?? -1) ?? "", false);
    }
    root.className = inChat() ? "in-chat" : "";
    const state = model.conn.state;
    statusDot.className = state;
    statusText.textContent = `${model.me ? `${model.me} · ` : ""}${CONN[state]}`;
    renderList();

    const c = model.conversation();
    const parent = model.parent(c);
    const peer = c && model.peer(c);
    title.textContent = c ? (parent ? `${model.label(parent)} ${model.label(c)}` : model.label(c)) : "/dev/x";
    sub.textContent = c
      ? [
          peer ? `${model.bots.has(peer) ? "bot, " : ""}${model.users.get(peer) ?? "offline"}` : `${c.members.length} member${c.members.length === 1 ? "" : "s"}, ${model.onlineIn(c.members)} online`,
          c.connector?.assignee && `assigned to ${c.connector.assignee}`,
          c.connector?.pinned && "pinned",
          c.connector && !parent && `connector: ${c.connector.name}`,
          c.archived && "archived",
          c.notify !== "all" && (c.notify === "mute" ? "muted" : "notify: mentions"),
          c.botsRead && "bots read everything",
          c.topic,
        ]
          .filter(Boolean)
          .join(" · ")
      : "";
    const outside = model.aim("");
    input.placeholder = model.asking ? "hidden: paste it here, then ⏎" : outside ? `${outside.text} (/team: only here)` : c ? `Message ${peer ? model.label(c) : (c.name ?? "")}` : "";
    const problem = state === "offline" ? model.conn.detail : undefined;
    banner.hidden = !problem && !update;
    banner.textContent = problem ? `○ offline: ${problem}` : `/dev/x ${update} is here. Tap to load it.`;
    banner.onclick = () => (problem ? socket.wake() : location.reload());
    renderPanel();
    if (model.panel) pageShown = null;
    else if (model.page !== pageShown || pageBox.hidden === !!model.page) {
      pageShown = model.page;
      renderPage();
    }
    if (model.results?.open && resultsShown !== model.resultsShown) {
      resultsShown = model.resultsShown;
      showResults();
    }
    hitBar.hidden = !model.hit || !model.results;
    if (model.hit && model.results) hitBar.textContent = model.hit.ready ? `‹ results · ${model.results.index + 1} of ${model.results.hits.length}` : "Going to that message…";
    if (inChat() || wide.matches) renderMessages();
    renderFoot();
    renderKeys();
    const unread = model.convs.filter((x) => x.unread && x.notify !== "mute").length;
    document.title = unread ? `(${unread}) /dev/x` : "/dev/x";
  }
  let pageShown: unknown = null;
  let resultsShown = 0;
  let queued = false;
  function render() {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      renderNow();
    });
  }

  model.on("change", () => {
    render();
    if (/^\/(j|join|thread)\s/i.test(input.value)) renderSuggestions(); // channels and threads arrive later
  });
  model.on("draft", (v) => setInput(v));
  model.on("gifs", chooseGif);
  wide.addEventListener("change", arrive);
  document.addEventListener("visibilitychange", () => {
    looking();
    model.setAway(document.hidden);
    if (!document.hidden) socket.wake();
  });
  window.addEventListener("online", () => socket.wake());

  render();
  socket.open();
}

void begin();
