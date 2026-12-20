// The chat screen:
// ╭─────────────────┬──────────────────────────────────╮
// │ Conversations   │ #it — server stuff · 3 members   │
// │ 1 # general (3) │ 10:02 mary  is the NVR back?     │
// ├─────────────────┴──────────────────────────────────┤
// │ > _                                                │
// ╰────────────────────────────────────────────────────╯
//  ● bryan@devx.internal · Ctrl+K switch · /help
// With several servers, the sidebar has all of them, or the open one (F12), and the input says where you are.
import React, { useEffect, useReducer, useRef, useState } from "react";
import { Box, Text, useApp, useInput, useStdin, useStdout, useWindowSize } from "ink";
import type { KeyName } from "@devx/protocol";
import type { FileInfo, GifHit } from "@devx/protocol";
import type { Hub, Session } from "../hub.js";
import type { ResolvedImageMode } from "../images.js";
import { downloadGiphy, gifName } from "../gif.js";
import { openImage, pickGif } from "../viewer.js";
import { LineInput } from "./LineInput.js";
import { cutTo, displayWidth, lastRows } from "../format.js";
import { buildItems, type Item } from "../items.js";
import { people, write } from "../people.js";
import { MessagePane, nameWidth, overflow, topScroll, windowItems, itemRows } from "./MessagePane.js";
import { Sidebar, serverColor, type Choosing } from "./Sidebar.js";
import { Page } from "./Page.js";
import { PanelView } from "./PanelView.js";
import { Results } from "./Results.js";
import { SignIn } from "./SignIn.js";
import { Suggestions } from "./Suggestions.js";
import { Switcher } from "./Switcher.js";
import { Dim, Hint, ThemeContext, useTheme } from "./theme.js";

const MAX_SUGGESTIONS = 6;
/** Rows for what a bot is thinking. */
const MAX_PROGRESS = 6;
const AWAY_AFTER_MS = 5 * 60_000;

/** Function keys, as different terminals send them. Ink knows them, but doesn't tell. */
const KEYS = new Map(
  ([["F1", "OP", "[11~", "[[A", "[P"], ["F2", "OQ", "[12~", "[[B", "[Q"], ["F3", "OR", "[13~", "[[C", "[R"],["F4", "OS", "[14~", "[[D", "[S"], ["F5", "[15~", "[[E"], ["F6", "[17~"], ["F7", "[18~"], ["F8", "[19~"], ["F9", "[20~"], ["F10", "[21~"], ["F12", "[24~"]] as [KeyName, ...string[]][]).flatMap(([key, ...all]) => all.map((x): [string, KeyName] => [`\x1b${x}`, key])),
);

export function App({ hub, imageMode }: { hub: Hub; imageMode: () => ResolvedImageMode }) {
  const { exit } = useApp();
  const { internal_eventEmitter: keys } = useStdin() as unknown as { internal_eventEmitter: NodeJS.EventEmitter };
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const away = useRef(false);
  const idleTimer = useRef<NodeJS.Timeout | null>(null);
  /** As it's on screen, so that one key isn't taken twice when it leads to another server's sign-in. */
  const signingIn = useRef(false);
  signingIn.current = !!hub.signIn || !hub.active?.chat;

  useEffect(() => {
    const onChange = () => rerender();
    const onQuit = () => exit();
    // In a chat, people's own keys decide. There are none before signing in.
    const onKey = (data: unknown) => {
      if (!signingIn.current) return;
      const key = KEYS.get(String(data));
      if (key === "F10") hub.next();
      else if (key === "F12") hub.toggleAll();
    };
    hub.on("change", onChange);
    hub.on("quit", onQuit);
    keys.on("input", onKey);
    rerender(); // what changed before this was listening
    return () => {
      hub.off("change", onChange);
      hub.off("quit", onQuit);
      keys.off("input", onKey);
    };
  }, [hub]);

  // Away after a while without keys.
  const activity = () => {
    if (away.current) {
      away.current = false;
      hub.setAway(false);
    }
    if (idleTimer.current) clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => {
      away.current = true;
      hub.setAway(true);
    }, AWAY_AFTER_MS);
  };
  useEffect(() => {
    activity();
    return () => {
      if (idleTimer.current) clearTimeout(idleTimer.current);
    };
  }, []);
  // Also keeps the keyboard on while one server's screen makes way for another's.
  useInput(activity);

  const theme = hub.colors;
  const { active } = hub;
  return (
    <ThemeContext.Provider value={theme}>
      {hub.signIn || !active?.chat ? <SigningIn hub={hub} /> : <Chat key={active.serverUrl} hub={hub} session={active} chat={active.chat} imageMode={imageMode()} />}
    </ThemeContext.Provider>
  );
}

/** The sizes of the frame's parts. */
function useLayout() {
  const { columns, rows } = useWindowSize();
  const width = Math.max(30, columns);
  const height = Math.max(8, rows);
  const showSidebar = width >= 60;
  const sideW = showSidebar ? Math.min(28, Math.max(18, Math.floor(width * 0.25))) : 0;
  return { columns, rows, width, height, showSidebar, sideW, mainW: width - 2 - sideW - (showSidebar ? 1 : 0) /* outer borders, gap */, bodyH: height - 1 /* status */ - 2 /* outer border */ - 2 /* input + its top border */ };
}

function Frame({ hub, choosing = null, input, status, children }: { hub: Hub; choosing?: Choosing | null; input: React.ReactNode; status: React.ReactNode; children: React.ReactNode }) {
  const theme = useTheme();
  const { width, height, showSidebar, sideW, mainW, bodyH } = useLayout();
  return (
    <Box flexDirection="column" width={width} height={height}>
      <Box flexDirection="column" borderStyle="round" borderColor={theme.border} width={width} height={height - 1}>
        <Box height={bodyH}>
          {showSidebar ? <Sidebar hub={hub} width={sideW} height={bodyH} choosing={choosing} /> : null}
          {showSidebar ? <Box width={1} /> : null}
          <Box flexDirection="column" width={mainW} height={bodyH}>
            {children}
          </Box>
        </Box>
        <Box borderStyle="single" borderColor={theme.border} borderLeft={false} borderRight={false} borderBottom={false} height={2}>
          {input}
        </Box>
      </Box>
      <Box height={1} width={width}>
        <Box flexGrow={1} flexShrink={1}>
          <Text wrap="truncate">{status}</Text>
        </Box>
        {hub.client && width >= 60 ? (
          <Box flexShrink={0} marginLeft={2} marginRight={1}>
            <Dim>{hub.client}</Dim>
          </Box>
        ) : null}
      </Box>
    </Box>
  );
}

/** "● work (3)  ○ home": every server, where there are several. */
function Servers({ hub }: { hub: Hub }) {
  const theme = useTheme();
  return (
    <>
      {hub.sessions.map((s) => {
        const st = s.chat?.model.conn.state;
        const unread = hub.unread(s);
        return (
          <Text key={s.serverUrl}>
            <Text color={st === "online" ? theme.ok : s.chat ? theme.warn : theme.error}> {st === "online" ? "●" : "○"}</Text>
            <Text color={serverColor(theme, hub, s)} bold={s === hub.active}>{` ${s.name}`}</Text>
            {unread ? <Text color={theme.unread}>{` (${unread})`}</Text> : null}
          </Text>
        );
      })}
    </>
  );
}

function SigningIn({ hub }: { hub: Hub }) {
  const theme = useTheme();
  const flow = hub.signIn;
  const { width, mainW, bodyH } = useLayout();
  const [input, setInput] = useState("");
  const step = flow?.step;
  useEffect(() => setInput(""), [flow, step]); // a password mustn't stay for the next question
  useInput((_ch, key) => {
    if (key.escape && !input && !flow?.skip()) hub.cancelSignIn();
  });
  if (!flow) return null;
  const keysText = hub.sessions.length ? "  ·  F10 next server · Ctrl+C quit" : " /dev/x · Ctrl+C quit";
  const { label, hidden, hint } = flow.prompt;
  return (
    <Frame
      hub={hub}
      input={
        <>
          <Text color={theme.accent} bold>{`${label} > `}</Text>
          <LineInput
            key={step}
            value={input}
            width={Math.max(10, width - 8 - label.length)}
            mask={hidden}
            placeholder={hint}
            onChange={setInput}
            onSubmit={(v) => {
              setInput("");
              void flow.submit(v);
            }}
          />
        </>
      }
      status={
        <>
          {hub.several ? <Servers hub={hub} /> : null}
          <Dim>{keysText}</Dim>
        </>
      }
    >
      <SignIn flow={flow} width={mainW} height={bodyH} canLeave={hub.sessions.some((s) => s.chat)} />
    </Frame>
  );
}

interface ChatProps {
  hub: Hub;
  session: Session;
  chat: NonNullable<Session["chat"]>;
  imageMode: ResolvedImageMode;
}

/** One server's conversation. The frame around it has the others. */
function Chat({ hub, session, chat: { api, model, linkBase }, imageMode }: ChatProps) {
  const { suspendTerminal } = useApp();
  const { stdin: input0, internal_eventEmitter: rawKeys } = useStdin() as unknown as { stdin: NodeJS.ReadStream; internal_eventEmitter: NodeJS.EventEmitter };
  const stdin = input0;
  const { stdout } = useStdout();
  const theme = useTheme();
  const { columns, rows, width, showSidebar, mainW, bodyH } = useLayout();
  const [input, setShown] = useState(session.draft);
  /** Remembered for when you come back from another server, but never a secret. */
  const setInput = (v: string) => {
    session.draft = model.asking ? "" : v;
    setShown(v);
  };
  const [drafts, setDrafts] = useState(0);
  /** The suggestion list: only while typing at the end of the line; -1 = nothing picked with ↑/↓ yet (Tab takes the first). */
  const [completing, setCompleting] = useState(false);
  const [picked, setPicked] = useState(-1);
  const [switcher, setSwitcher] = useState(false);
  /** Choosing someone in the sidebar (Ctrl+P). */
  const [choosing, setChoosing] = useState<Choosing | null>(null);
  const tops = useRef(new Map<number, number>());
  const [scroll, setScroll] = useState(0);
  /** A message taller than the pane, scrolled through: how many of its rows are hidden below. */
  const [lift, setLift] = useState<{ key: string; rows: number } | null>(null);
  /** What /search found is on screen. */
  const results = !switcher && model.results?.open ? model.results : null;
  const panel = switcher ? null : model.panel;
  /** A field of the panel is being typed in: every key is its. */
  const [filling, setFilling] = useState(false);
  const fills = useRef(false); // the same, without waiting for the screen: several keys can arrive at once
  const inField = !!panel && filling;
  const page = switcher || panel ? null : model.page;
  const lastItem = useRef<{ id: number | null; key?: string }>({ id: null });

  const serverKey = (action: string, label: string) => {
    const key = model.keysHere().find((k) => k.command === `/servers ${action}`)?.key;
    return key ? `${key} ${label} · ` : "";
  };

  // Function keys with a command
  useEffect(() => {
    const onKey = (data: unknown) => {
      const key = KEYS.get(String(data));
      if (!key) return;
      if (model.panel && (fills.current || model.panel.press(key))) return;
      // To another server from anywhere: what's open here stays as it is
      const command = model.keysHere().find((k) => k.key === key)?.command;
      if (command === "/servers next" && hub.several) return hub.next();
      if (command === "/servers all" && hub.several) return hub.toggleAll();
      if (switcher || choosing || results) return;
      model.pressKey(key, session.draft, (command) => {
        setScroll(0);
        void model.submit(command);
      });
    };
    rawKeys.on("input", onKey);
    return () => void rawKeys.off("input", onKey);
  });

  // What the model asks of the screen.
  useEffect(() => {
    const onDraft = (text: string) => {
      setInput(text);
      setCompleting(false);
      setDrafts((n) => n + 1);
    };
    const onView = (file: FileInfo) => void viewImage(file);
    model.on("view", onView);
    model.on("gifs", chooseGif);
    model.on("draft", onDraft);
    return () => {
      model.off("view", onView);
      model.off("gifs", chooseGif);
      model.off("draft", onDraft);
    };
  });

  async function viewImage(file: FileInfo) {
    let show: ReturnType<typeof openImage>;
    try {
      show = openImage(await model.during(`Loading ${file.name}…`, () => api.download(file.url)), file.name, imageMode, Math.max(10, columns - 2), Math.max(4, rows - 3));
    } catch (err) {
      return model.say(`Can't show ${file.name}: ${(err as Error).message}`, "error");
    }
    await suspendTerminal(() => show(stdin, stdout as NodeJS.WriteStream));
  }

  async function chooseGif({ gifs, conversationId }: { gifs: GifHit[]; conversationId: number }) {
    let hit = null as GifHit | null;
    try {
      await suspendTerminal(async () => {
        hit = await pickGif({ gifs, preview: (id) => downloadGiphy(id, "preview"), mode: imageMode, cols: Math.max(10, columns - 2), rows: Math.max(4, rows - 4) }, stdin, stdout as NodeJS.WriteStream);
      });
      if (hit) await model.sendGif(conversationId, hit.id, gifName(hit.title, hit.id));
    } catch (err) {
      model.say((err as Error).message, "error");
    }
  }

  // ------------------------------------------------------------------ layout
  const suggestions = completing && !switcher && !results ? model.suggest(input) : { word: "", items: [] };
  const sugN = suggestions.items.length;
  const sugH = Math.max(0, Math.min(sugN, MAX_SUGGESTIONS, bodyH - 4));
  const menuOpen = sugH > 0;
  const sugAt = Math.min(Math.max(0, picked), sugN - 1);
  const live = switcher || results || page || panel ? [] : model.progressIn(model.current).flatMap((p) => lastRows(`${p.username}: ${p.text}`, mainW - 2, MAX_PROGRESS).map((text) => ({ text, writing: p.writing })));
  const liveRows = live.slice(-Math.max(0, Math.min(MAX_PROGRESS, Math.floor((bodyH - 2 - sugH) / 2))));
  const paneH = Math.max(1, bodyH - 2 - sugH - liveRows.length); // header + footer lines

  const accept = () => {
    const v = input.slice(0, input.length - suggestions.word.length) + suggestions.items[sugAt]!.insert;
    setInput(v);
    model.typed(v);
    setDrafts((n) => n + 1); // cursor to the end
    setPicked(-1);
    setCompleting(v.endsWith(" ")); // on to its argument
  };

  // A secret that isn't asked for anymore mustn't stay in the input, where it would become a message.
  const asking = model.asking;
  useEffect(() => {
    if (!asking) return;
    return () => setInput("");
  }, [asking]);


  const conv = model.conversation();
  const items = buildItems(model, model.current);

  // Keep the view still while scrolled up and new messages arrive below (older ones loading above don't move it).
  const last = items.at(-1)?.key;
  const prev = lastItem.current;
  if (prev.id === model.current && scroll > 0 && prev.key !== last) {
    const at = items.findIndex((i) => i.key === prev.key);
    if (at >= 0) setScroll((s) => s + items.length - 1 - at);
  }
  lastItem.current = { id: model.current, key: last };

  const nameW = nameWidth(items, model.bots);
  const maxScroll = topScroll(items, mainW, paneH, nameW, model.bots);
  const shown = windowItems(items, Math.min(scroll, maxScroll), mainW, paneH, nameW, model.bots);
  const tallBy = (list: Item[]) => (list.length === 1 ? overflow(list[0]!, mainW, paneH, nameW, model.bots) : 0);
  const tall = tallBy(shown);
  const cut = tall && lift?.key === shown[0]!.key ? Math.min(lift.rows, tall) : 0;

  // A search result that was just opened: into view, with what came after it below.
  const { hit } = model;
  useEffect(() => {
    if (!hit?.ready) return;
    const key = `m${hit.messageId}`;
    const at = items.findIndex((i) => i.key === key);
    if (at < 0) return;
    let s = items.length - 1 - at;
    for (let more = Math.floor(paneH / 2); s > 0 && more > 0; s--) {
      more -= itemRows(items[items.length - s]!, mainW, nameW, model.bots);
      if (more < 0 || !windowItems(items, s - 1, mainW, paneH, nameW, model.bots).some((i) => i.key === key)) break;
    }
    setScroll(s);
  }, [hit, hit?.ready]);

  const step = Math.max(1, shown.length - 1);
  const scrollBy = (delta: number) => {
    const next = Math.max(0, Math.min(maxScroll, scroll + delta));
    setScroll(next);
    // Down to a message taller than the pane: from its beginning
    const then = windowItems(items, next, mainW, paneH, nameW, model.bots);
    setLift(delta < 0 && tallBy(then) ? { key: then[0]!.key, rows: tallBy(then) } : null);
    // Near the top of what's loaded: fetch older messages.
    if (delta > 0 && model.current !== null && items.length - next - shown.length < step * 2) void model.loadOlder(model.current);
  };

  const switchTo = (fn: () => void) => {
    fn();
    setScroll(0);
  };

  /** Tab and Alt+arrows: conversations, then the people you haven't written with. */
  const move = (by: number) =>
    switchTo(() => {
      if (!showSidebar) return hub.cycle(by);
      const person = hub.cycleAll(by, choosing);
      setChoosing(person && { ...person, tab: true });
    });

  useInput((ch, key) => {
    if (switcher || inField) return; // it has the keyboard
    // Going elsewhere drops what isn't saved yet, so that's asked once
    if (panel && !choosing && ((key.ctrl && (ch === "k" || ch === "p")) || (key.meta && (key.upArrow || key.downArrow || /^[1-9]$/.test(ch)))) && !panel.mayLeave()) return;
    if (results) {
      if (key.ctrl && ch === "k") setSwitcher(true);
      return; // the rest is for the list itself
    }
    if (key.escape && model.asking) return model.cancelAsking();
    if (key.ctrl && ch === "k") {
      setChoosing(null);
      return setSwitcher(true);
    }
    if (choosing || (key.ctrl && ch === "p")) {
      // Everyone in the sidebar, on every server it shows.
      const persons = hub.shown.flatMap((s) => (s.chat ? people(s.chat.model).map((p) => ({ session: s, name: p.name, p })) : []));
      if (key.ctrl && ch === "p") {
        if (!showSidebar) return setSwitcher(true); // no room for the list: the switcher finds people too
        const mine = persons.filter((x) => x.session === session);
        return setChoosing(choosing ? null : (mine.find((x) => x.p.dm?.id === model.current) ?? mine[0] ?? persons[0] ?? null));
      }
      if (choosing!.tab && (key.tab || (key.meta && (key.upArrow || key.downArrow)))) return move(key.shift || key.upArrow ? -1 : 1);
      const at = Math.max(0, persons.findIndex((x) => x.session === choosing!.session && x.name === choosing!.name));
      const go = (to: number) => setChoosing(persons[Math.max(0, Math.min(persons.length - 1, to))] ?? null);
      if (key.return) {
        const x = persons[at];
        setChoosing(null);
        return x?.session.chat && switchTo(() => (hub.activate(x.session), write(x.session.chat!.model, x.p)));
      }
      if (key.tab) return go((at + (key.shift ? -1 : 1) + persons.length) % persons.length);
      if (key.upArrow || key.downArrow) return go(at + (key.upArrow ? -1 : 1));
      if (key.pageUp || key.pageDown) return go(at + (key.pageUp ? -8 : 8));
      if (key.escape) return setChoosing(null);
      // A letter goes to the next name that starts with it.
      const next = [...persons.slice(at + 1), ...persons.slice(0, at + 1)].find((x) => ch && !key.ctrl && !key.meta && x.name.startsWith(ch.toLowerCase()));
      return next && setChoosing(next);
    }
    if (menuOpen) {
      if ((key.tab && !key.shift) || (key.return && picked >= 0)) return accept();
      if (!key.meta && (key.upArrow || key.downArrow)) return setPicked((sugAt + (key.upArrow ? -1 : 1) + sugN) % sugN);
      if (key.escape) return setCompleting(false);
    }
    if (panel && input && key.escape) return setInput("");
    if (panel && !(key.meta && (key.upArrow || key.downArrow || /^[1-9]$/.test(ch)))) return; // the rest is for the panel
    if (key.tab && page?.fill && !input) return page.fill();
    if (key.tab) return move(key.shift ? -1 : 1);
    if (key.meta && key.upArrow) return move(-1);
    if (key.meta && key.downArrow) return move(1);
    if (key.meta && /^[1-9]$/.test(ch)) return switchTo(() => hub.goTo(Number(ch) - 1));
    if (page) return; // the rest is for the page itself
    // Through a message taller than the pane first, keeping one row
    if (key.pageUp) return cut < tall ? setLift({ key: shown[0]!.key, rows: Math.min(tall, cut + Math.max(1, paneH - 1)) }) : scrollBy(step);
    if (key.pageDown) return cut > 0 ? setLift({ key: shown[0]!.key, rows: Math.max(0, cut - Math.max(1, paneH - 1)) }) : scrollBy(-step);
    if (key.escape && model.hit) {
      setScroll(0);
      return model.backToResults();
    }
    if (key.escape) return scroll > 0 || cut ? (setScroll(0), setLift(null)) : model.hideNotes();
  });

  const submit = (v: string) => {
    if (panel && v.trim() && !panel.mayLeave()) return setDrafts((n) => n + 1); // it stays in the input
    setInput("");
    setCompleting(false);
    setPicked(-1);
    setScroll(0);
    void model.submit(v);
  };

  // ------------------------------------------------------------------ pieces
  const parent = model.parent(conv);
  const title = conv ? (parent ? `${model.label(parent)} ${model.label(conv)}` : model.label(conv)) : "/dev/x";
  const sub = conv
    ? [
        conv.topic,
        conv.type !== "dm" ? `${conv.members.length} member${conv.members.length === 1 ? "" : "s"}, ${model.onlineIn(conv.members)} online` : `${model.bots.has(model.peer(conv)!) ? "bot, " : ""}${model.users.get(model.peer(conv)!) ?? "offline"}`,
        conv.connector?.assignee ? `assigned to ${conv.connector.assignee}` : "",
        conv.connector?.pinned ? "pinned" : "",
        conv.connector && !parent ? `connector: ${conv.connector.name}` : "",
        conv.archived ? "archived" : "",
        conv.notify === "mute" ? "muted" : conv.notify === "mentions" ? "notify: mentions" : "",
        conv.botsRead ? "bots read everything" : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  const busy = model.activity(model.current);
  const aim = model.aim(input);
  /** It would go out without a command, so it's in the line itself, which is always in view. */
  const outside = aim?.plain ? `${cutTo(aim.text, Math.max(12, Math.floor(width / 3)))} ` : "";
  const footer =
    hit && model.results ? (
      <Text color={theme.warn}>{hit.ready ? `Result ${model.results.index + 1} of ${model.results.hits.length} · Esc: back to the results` : "Going to that message…"}</Text>
    ) : scroll > 0 ? (
      <Text color={theme.warn}>{`↓ ${scroll} newer · PgDn / Esc to jump back`}</Text>
    ) : aim && !aim.plain ? (
      aim.out ? <Text color={theme.warn} bold wrap="truncate">{aim.text}</Text> : <Dim wrap="truncate">{aim.text}</Dim>
    ) : busy ? (
      <Dim italic>
        {busy}
      </Dim>
    ) : (
      <Text> </Text>
    );

  const st = model.conn.state;
  const dot = st === "online" ? theme.ok : st === "signed-out" ? theme.error : theme.warn;
  let host = "";
  try {
    host = new URL(linkBase).host;
  } catch {
    /* ignore */
  }
  const unreadElsewhere = hub.order().filter((x) => !(x.session === session && x.c.id === model.current) && x.c.unread > 0).length;
  // Always in view where you type: with several servers, the wrong one is easily written to.
  const where = hub.several ? session.name : "";
  /** Where a message goes, while a page covers the conversation's name. */
  const here = conv ? cutTo(title, Math.max(8, Math.floor(width / 4))) : "";

  const updateText = model.update ? ` update: ${model.update.from} → ${model.update.to} ·` : "";
  const stateText = ` ${st === "online" ? (hub.several ? "" : `${model.me}@${host}`) : st}${model.conn.detail && st !== "online" ? ` — ${model.conn.detail}` : ""}`;
  const keysText = `  ·  ${panel ? "" : model.keyHints().map((k) => `${k.key} ${k.label} · `).join("")}${hub.several ? serverKey("next", "next server") + serverKey("all", hub.all ? "one" : "all") : ""}Ctrl+K switch · Ctrl+P people · F1 help · Ctrl+C quit`;
  return (
    <Frame
      hub={hub}
      choosing={choosing}
      input={
        <>
          {where ? <Text color={serverColor(theme, hub, session)} bold>{`${where} `}</Text> : null}
          {page && here ? <Dim>{`${here} `}</Dim> : null}
          {outside ? <Text color={theme.warn} bold>{outside}</Text> : null}
          <Text color={theme.accent} bold>
            {"> "}
          </Text>
          <LineInput
            value={input}
            history={session.sent}
            active={!switcher && !results && !inField && choosing === null}
            only={panel ? (text) => !fills.current && text.startsWith("/") && !(panel.current?.kind === "field" && (panel.current.field.secret || panel.current.field.command)) : undefined}
            escTaken={!!page}
            toEnd={drafts}
            width={width - 6 - (where ? where.length + 1 : 0) - (page && here ? displayWidth(here) + 1 : 0) - displayWidth(outside)}
            menu={menuOpen ? (picked >= 0 ? "picked" : "open") : page && !input ? "open" : undefined}
            onChange={(v, completable) => {
              setInput(v);
              setCompleting(completable);
              setPicked(-1);
              model.typed(v);
            }}
            onSubmit={submit}
            mask={!!asking}
            placeholder={panel ? "/ for a command   (Esc closes the settings)" : asking ? "hidden: paste it here, then Enter" : aim?.plain ? "sent as you write it   (/team text: only here)" : conv ? `Message ${model.label(conv)}   (/help for commands)` : ""}
          />
        </>
      }
      status={
        <>
          {hub.several ? <Servers hub={hub} /> : <Text color={dot}> ●</Text>}
          {updateText ? <Text color={theme.warn} bold>{updateText}</Text> : null}
          <Dim>
            {stateText}
            <Hint>{keysText}</Hint>
          </Dim>
        </>
      }
    >
      {switcher ? (
        <Switcher
          hub={hub}
          width={mainW}
          height={bodyH}
          onClose={() => {
            setSwitcher(false);
            setScroll(0);
          }}
        />
      ) : panel ? (
        <>
          <PanelView panel={panel} width={mainW} height={bodyH - sugH} active={choosing === null && !input} onFilling={(on) => setFilling((fills.current = on))} taken={() => session.draft !== ""} onLeave={() => model.leavePanel()} onOpen={(open) => model.openLink(open)} />
          {menuOpen ? <Suggestions items={suggestions.items} selected={sugAt} width={mainW} height={sugH} /> : null}
        </>
      ) : page ? (
        <>
          <Page page={page} plugins={model.pluginNames} width={mainW} height={bodyH - sugH} keys={choosing ? "off" : menuOpen ? "menu" : input ? "typing" : "all"} onClose={() => model.closePage()} tops={tops.current} />
          {menuOpen ? <Suggestions items={suggestions.items} selected={sugAt} width={mainW} height={sugH} /> : null}
        </>
      ) : results ? (
        <Results model={model} results={results} width={mainW} height={bodyH} />
      ) : (
        <>
          <Text wrap="truncate">
            <Text bold color={theme.title}>
              {title}
            </Text>
            {!showSidebar && unreadElsewhere ? <Text color={theme.unread}>{`  (${unreadElsewhere} other${unreadElsewhere > 1 ? "s" : ""} unread, Tab)`}</Text> : null}
            <Dim>{sub ? ` — ${sub}` : ""}</Dim>
          </Text>
          <MessagePane model={model} items={shown} width={mainW} height={paneH} linkBase={linkBase} numbers={model.numbers(input)} marked={hit?.messageId} cut={cut} />
          {liveRows.map((row, i) => (
            <Text key={i} wrap="truncate">
              <Text color={theme.accent}>│ </Text>
              {row.writing ? <Text color={theme.text}>{row.text}</Text> : <Dim italic>{row.text}</Dim>}
            </Text>
          ))}
          <Box height={1}>{footer}</Box>
          {menuOpen ? <Suggestions items={suggestions.items} selected={sugAt} width={mainW} height={sugH} /> : null}
        </>
      )}
    </Frame>
  );
}
