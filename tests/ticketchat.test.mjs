import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { fakeFor } from "./fake-gpui.mjs";
import { leadSleep, LEAD_ASLEEP, TICKET_VIEWS, ticketViews, leadOn, leadStatus, leadSend, leadEvents, daemonActions, diffPrs, diffArgs, viewOf, chatSessions, pickSession, chatTarget, chatEmpty, ownChat, composerRoute, NO_AGENT, askedView, panelOpen, panelShown, shortDigest, chatPanel, sessionRows, newSession, composerTargets, defaultView, turnBanner, yourMove, RUN_TABS, runTab, blankStart, startPaths, briefReady, briefParts, briefCard, blueprintPicked, interviewStrip, triagePick, pickChips, NO_PIPELINE, NO_BLUEPRINT, VIEW_KEY, OPEN_KEY, PANEL_KEY, PANEL_MIN } from "../lib/ticketchat.js";

// The V2 Chat view (mods/factory-chat): which session it shows, the transcript it reads and the
// terminal it types into, then its real render() against tests/fake-gpui.mjs, and the gate.
const FAKE = pathToFileURL("tests/fake-gpui.mjs").href;
const LIB = pathToFileURL("lib/").href;
const EMPTY = `data:text/javascript,${encodeURIComponent("export default null;")}`;
registerHooks({
  resolve(spec, ctx, next) {
    if (fakeFor(spec)) return { url: fakeFor(spec), shortCircuit: true };
    if (spec === "./sample.js" || spec === "./sample-reviews.js" || spec === "./sample-prs.js" || spec === "./lib/cli.js" || spec === "../lib/cli.js") return { url: EMPTY, shortCircuit: true };
    if (spec.startsWith("./lib/") && ctx.parentURL?.includes("/mods/")) return next(new URL(spec.slice(6), LIB).href, ctx);
    if (spec.startsWith("../lib/") && ctx.parentURL?.includes("/mods/")) return next(new URL(spec.slice(7), LIB).href, ctx);
    if (spec === "./chat/host.js" && ctx.parentURL?.includes("/mods/factory-ticket/")) return next(pathToFileURL("mods/factory-chat/chat/host.js").href, ctx);
    return next(spec, ctx);
  },
});
const { fake, cx, find, text } = await import(FAKE);
const { ChatView, resultWord, splitCode } = await import("../mods/factory-chat/chat/chat.js");

const NOW = Date.parse("2026-11-22T12:00:00Z");
const ROWS = [
  { id: 1, stage: "plan", agent: "planner", terminal: "t2", started_at: "2026-11-20T09:00:00Z", ended_at: "2026-11-20T09:30:00Z", claude_session: "aaaa", transcript: "/p/aaaa.jsonl" },
  { id: 2, stage: "implement", agent: "builder", terminal: "t3", started_at: "2026-11-20T10:00:00Z", ended_at: "2026-11-20T11:00:00Z", claude_session: "bbbb", transcript: "/p/bbbb.jsonl" },
  { id: 3, stage: "implement", agent: "builder", terminal: "t7", started_at: "2026-11-20T11:05:00Z", ended_at: null, claude_session: "cccc", transcript: "/p/cccc.jsonl" },
];
const ticket = (o = {}) => ({ id: 412, state: "running", terminal: "t7", stage: "implement", agent: "builder", ...o });

test("the switcher lists every session oldest first, numbered within its stage, the live one marked", () => {
  const list = chatSessions(ROWS, ticket(), NOW);
  assert.deepEqual(list.map((x) => x.label), ["plan · 1 · Nov 20", "implement · 1 · Nov 20", "implement · 2 · Nov 20"]);
  assert.deepEqual(list.map((x) => x.live), [false, false, true]);
  assert.deepEqual(list.map((x) => x.file), ["/p/aaaa.jsonl", "/p/bbbb.jsonl", "/p/cccc.jsonl"]);
  // An open session whose terminal isn't the ticket's (status.json has moved on) isn't live.
  assert.deepEqual(chatSessions(ROWS, ticket({ terminal: "t9" }), NOW).map((x) => x.live), [false, false, false]);
  assert.deepEqual(chatSessions(null, ticket(), NOW), []);
});

test("the chat shows the session you pick, else the live one, else the newest with a transcript", () => {
  const list = chatSessions(ROWS, ticket(), NOW);
  assert.equal(pickSession(list).id, 3);
  assert.equal(pickSession(list, 1).id, 1);
  assert.equal(pickSession(list, 99).id, 3); // a pick that's gone falls back
  const parked = chatSessions([...ROWS.slice(0, 2), { ...ROWS[2], ended_at: "2026-11-20T12:00:00Z", transcript: null, claude_session: null }], ticket({ terminal: null }), NOW);
  assert.equal(pickSession(parked).id, 2); // the newest with a transcript
  assert.equal(pickSession([]), null);
});

test("the live session reads its transcript and types into the ticket's terminal", () => {
  const list = chatSessions(ROWS, ticket(), NOW);
  assert.deepEqual(chatTarget(ticket(), pickSession(list), { sessions: list }), { file: "/p/cccc.jsonl", terminal: "t7", readonly: false, note: null });
});

test("read-only: no agent running, an earlier session, or sample data", () => {
  const parkedT = ticket({ state: "parked", terminal: null });
  const parked = chatSessions(ROWS.map((r) => ({ ...r, ended_at: r.ended_at ?? "2026-11-20T12:00:00Z" })), parkedT, NOW);
  assert.deepEqual(chatTarget(parkedT, pickSession(parked), { sessions: parked }), { file: "/p/cccc.jsonl", terminal: null, readonly: true, note: NO_AGENT });
  assert.equal(NO_AGENT, "No agent running. Press + to open your own session, or use Talk it through (u) or Answer & resume.");
  const list = chatSessions(ROWS, ticket(), NOW);
  const old = chatTarget(ticket(), pickSession(list, 2), { sessions: list });
  assert.equal(old.terminal, null);
  assert.equal(old.file, "/p/bbbb.jsonl");
  assert.equal(old.note, "An earlier session, read-only. implement · 2 · Nov 20 is live: pick it to message the agent.");
  assert.deepEqual(chatTarget(ticket(), pickSession(list), { daemon: false, sessions: list }).terminal, null);
  assert.match(chatEmpty(null, [], { terminal: null }), /No agent session yet/);
  assert.match(chatEmpty({ cloud: true }, [{}], { terminal: null }), /cloud/);
});

test("the gate: Overview · Chat · Diff only with V2_UI on; ⌘⌥7–9 pick them", () => {
  assert.equal(ticketViews({ ui: { v2: false } }), null);
  assert.equal(ticketViews(null), null);
  assert.deepEqual(ticketViews({ ui: { v2: true } }).map((v) => v.title), ["Overview", "Chat", "Diff"]);
  assert.equal(viewOf("view-chat"), "chat");
  assert.equal(viewOf("tab-1"), null);
  const keys = JSON.parse(readFileSync("keys.json", "utf8"))["layout:factory"];
  for (const v of TICKET_VIEWS) assert.equal(keys[`cmd-alt-${v.key}`], `factory-ticket.view-${v.id}`);
  // ⌘⌥1–6 stay the Overview's tabs, so the new chords take keys nothing else has.
  assert.deepEqual(TICKET_VIEWS.map((v) => v.key), ["7", "8", "9"]);
});

// ── the chat's render ──────────────────────────────────────────────────────

const LINES = [
  { type: "user", cwd: "/w/acme", message: { content: "Add the rate limiter<system-reminder>x</system-reminder>" } },
  { type: "assistant", message: { id: "m1", model: "claude-opus-5-5", content: [{ type: "text", text: "I'll read the config first." }, { type: "tool_use", id: "u1", name: "Read", input: { file_path: "src/app.ts" } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "a\nb\nc" }] } },
  { type: "assistant", message: { id: "m2", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "u2", name: "Bash", input: { command: "npm test" } }, { type: "tool_use", id: "u3", name: "Edit", input: { file_path: "src/limit.ts" } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u2", content: "1 failing", is_error: true }, { type: "tool_result", tool_use_id: "u3", content: "ok" }] } },
].map((x) => JSON.stringify(x));

function chat(props, { lines = LINES, terminals = [], prep = () => {} } = {}) {
  fake.terminals = terminals;
  const v = new ChatView();
  v.init(props, cx);
  v.render(cx); // starts the transcript (follow → start); cx.spawn is a no-op here
  for (const l of lines) v.t?.feed(l);
  prep(v);
  const tree = v.render(cx);
  const all = find(tree, () => true);
  return { v, ids: new Set(all.map(({ n }) => n.calls.id?.[0]).filter(Boolean)), words: all.map(({ n }) => text(n)).join("\n") };
}
const props = (o = {}) => ({ ticket: { id: 412, terminal: "t7", state: "running" }, who: "builder", sessions: chatSessions(ROWS, ticket(), NOW), daemon: true, ...o });

test("live: the transcript with folded tool rows, the session switcher and an enabled composer", () => {
  const { v, ids, words } = chat(props(), { terminals: [{ address: "t7", status: "idle" }] });
  assert.equal(v.file, "/p/cccc.jsonl");
  for (const id of ["chat-head", "sessions", "session-1", "session-2", "session-3", "composer", "send", "search", "side-toggle"]) assert.ok(ids.has(id), id);
  assert.ok(!ids.has("composer-disabled"));
  assert.match(words, /Add the rate limiter/);
  assert.doesNotMatch(words, /system-reminder/);
  assert.match(words, /I'll read the config first\./);
  assert.match(words, /3 tool calls · Read, Bash, Edit/); // a turn's calls fold into one line
  assert.doesNotMatch(words, /src\/app\.ts/);
  assert.match(words, /opus-5-5 · live in t7/);
  assert.match(words, /typed into t7/);
});

test("a folded line opens to a row per call: its name, argument and result; a row opens to its output", () => {
  const group = (v) => v.t.entries.find((e) => e.kind === "tools").key;
  const { ids, words } = chat(props(), { prep: (v) => { v.open.add(group(v)); v.open.add(`${group(v)}-t1`); } });
  for (const n of [0, 1, 2]) assert.ok([...ids].some((id) => id.startsWith("tool-") && id.endsWith(`-t${n}`)), `row ${n}`);
  assert.match(words, /Read\nsrc\/app\.ts\n3 lines/);
  assert.match(words, /Bash\nnpm test\nerror/);
  assert.match(words, /~~~~text\n1 failing\n~~~~/); // the opened row's output
  assert.doesNotMatch(words, /~~~~text\na\nb\nc/); // the closed one's isn't drawn
});

test("read-only: no agent running disables the composer with the note", () => {
  const parkedT = ticket({ state: "parked", terminal: null });
  const ended = ROWS.map((r) => ({ ...r, ended_at: r.ended_at ?? "2026-11-20T12:00:00Z" }));
  const { ids, words } = chat(props({ ticket: { id: 412, terminal: null, state: "parked" }, sessions: chatSessions(ended, parkedT, NOW) }));
  assert.ok(ids.has("composer-disabled"));
  assert.ok(!ids.has("send"));
  assert.match(words, /No agent running\. Press \+ to open your own session, or use Talk it through \(u\) or Answer & resume\./);
  assert.match(words, /read-only/);
  assert.match(words, /I'll read the config first\./); // the transcript still shows
});

test("the switcher: picking an earlier session reads its transcript, read-only", () => {
  const { v, ids, words } = chat(props(), { prep: (v) => v.pick(2, cx) });
  assert.equal(v.file, "/p/bbbb.jsonl");
  assert.ok(ids.has("composer-disabled"));
  assert.match(words, /An earlier session, read-only\. implement · 2 · Nov 20 is live/);
});

test("a question on the terminal: its choices as buttons in the ask card", () => {
  const screen = ["Do you want to make this edit to limit.ts?", "❯ 1. Yes", "  2. Yes, allow all edits this session", "  3. No, and tell Claude what to do differently", "Esc to cancel"].join("\n");
  const { ids, words } = chat(props(), { terminals: [{ address: "t7", status: "blocked" }], prep: (v) => { v.screen = screen; } });
  for (const id of ["question", "choice-0", "choice-1", "choice-2", "key-esc"]) assert.ok(ids.has(id), id);
  assert.match(words, /BUILDER ASKS YOU/);
  assert.match(words, /Yes, allow all edits this session/);
});

test("queued messages show as Queued with Send now and Edit while the agent works", () => {
  const { ids, words } = chat(props(), {
    terminals: [{ address: "t7", status: "working" }],
    lines: [...LINES, JSON.stringify({ type: "queue-operation", operation: "enqueue", content: "also cover the login route" })],
    prep: (v) => { v.pending = [{ text: "also cover the login route", users: 1, at: Date.now() }]; },
  });
  for (const id of ["pending-0", "send-now-0", "edit-q-0"]) assert.ok(ids.has(id), id);
  assert.match(words, /Queued · the agent reads it at its next step/);
  assert.match(words, /■ Stop/);
});

test("⌘F search shows only the messages that match", () => {
  const { words, ids } = chat(props(), { prep: (v) => { v.searching = true; v.search = { value: () => "rate limiter", set_value() {}, focus() {}, on() {} }; } });
  assert.ok(ids.has("search-bar"));
  assert.match(words, /Add the rate limiter/);
  assert.doesNotMatch(words, /I'll read the config first/);
  assert.match(words, /1 match\b/);
});

test("a tool row's result in a few words", () => {
  const item = (result, o = {}) => ({ result, error: false, images: [], ...o });
  assert.equal(resultWord(item(null)), "…");
  assert.equal(resultWord(item("boom", { error: true })), "error");
  assert.equal(resultWord(item("a3f91c2")), "a3f91c2");
  assert.equal(resultWord(item("1\n2\n3")), "3 lines");
  assert.equal(resultWord(item("")), "done");
});


test("a reply is cut at its fenced code blocks, each drawn with Copy", () => {
  assert.deepEqual(splitCode("Run this:\n```sh\nnpm test\n```\nThen look."), [{ md: "Run this:" }, { code: "npm test", lang: "sh", fence: "```" }, { md: "Then look." }]);
  assert.deepEqual(splitCode("no code"), [{ md: "no code" }]);
});

// ── the gate on the Ticket page ────────────────────────────────────────────

const status = JSON.parse(readFileSync("fixtures/acme-api/status.json", "utf8"));
const { default: FactoryTicket } = await import("../mods/factory-ticket/main.js");
function page(v2, view) {
  fake.status = { ...structuredClone(status), source: "fixture", ui: { v2 } };
  const p = new FactoryTicket();
  p.init({}, cx);
  if (view) p.view = view;
  p.files = {};
  p.id = p.at = undefined;
  const all = find(p.render(cx), () => true);
  return new Set(all.map(({ n }) => n.calls.id?.[0]).filter(Boolean));
}

test("gate on: the Ticket page has Overview · Chat · Diff; Chat embeds the chat, Diff the diff", () => {
  const ids = page(true, "overview");
  for (const id of ["views", "view-overview", "view-chat", "view-diff", "overview", "ticket-left", "ticket-right"]) assert.ok(ids.has(id), id);
  const chatIds = page(true, "chat");
  assert.ok(chatIds.has("chat-view"));
  assert.ok(!chatIds.has("ticket-left"));
  assert.ok(page(true, "diff").has("diff-view"));
});

test("gate off: the page is today's, with no switch and no chat", () => {
  const ids = page(false, "chat");
  for (const id of ["views", "view-chat", "chat-view", "diff-view", "factory-chat"]) assert.ok(!ids.has(id), id);
  assert.ok(ids.has("ticket"));
});

// ── phase 2: the sidebar as the thread list, and the Changes + ticket memory panel ─────────

test("a sidebar click's ask opens this ticket on its view while fresh; ⌘⌥0 toggles the panel", () => {
  const at = NOW - 2000;
  assert.equal(askedView({ id: 412, view: "chat", at }, 412, NOW), "chat");
  assert.equal(askedView({ id: 412, view: "chat", at }, 418, NOW), null); // another ticket's
  assert.equal(askedView({ id: 412, view: "chat", at: NOW - 60_000 }, 412, NOW), null); // stale, from before a restart
  assert.equal(askedView({ id: 412, view: "nope", at }, 412, NOW), null);
  assert.equal(askedView(null, 412, NOW), null);
  const keys = JSON.parse(readFileSync("keys.json", "utf8"))["layout:factory"];
  assert.equal(keys["cmd-alt-0"], "factory-ticket.chat-panel");
  assert.equal(Object.keys(keys).filter((k) => keys[k] === "factory-ticket.chat-panel").length, 1);
});

test("the panel: open unless this viewer closed it, folded away on a narrow Chat view", () => {
  assert.equal(panelOpen(null), true);
  assert.equal(panelOpen(true), true);
  assert.equal(panelOpen(false), false);
  assert.equal(panelShown(true, PANEL_MIN + 200), true);
  assert.equal(panelShown(true, PANEL_MIN - 1), false);
  assert.equal(panelShown(true, 0), true); // not measured yet
  assert.equal(panelShown(false, 2000), false);
});

const DIGEST = { from: 412, at: "2026-11-22T11:00:00Z", edited: null,
  text: "## Decisions and why\n- Token bucket, not fixed window\n- none\n## Open questions\n- none\n## Current state\n- S2 middleware half done\n- tests red on burst\n- a\n- b" };
const DIFF = "diff --git a/src/limit.ts b/src/limit.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/limit.ts\n@@ -0,0 +1,2 @@\n+export const a = 1;\n+export const b = 2;\n"
  + "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n same\n";

test("the panel's content: files changed with +/−, the digest short (Current state first), the last events", async () => {
  const { diffFiles, mdSections } = await import("../lib/ticketv2.js");
  const short = shortDigest(mdSections(DIGEST.text));
  assert.deepEqual(short.map((x) => x.heading), ["Current state", "Decisions and why"]); // "- none" only: Open questions left out
  assert.deepEqual(short[0].lines, ["- S2 middleware half done", "- tests red on burst", "- a"]); // three lines a section
  const events = [1, 2, 3, 4, 5, 6].map((n) => ({ kind: "stage", text: `event ${n}`, at: "2026-11-22T10:00:00Z" }));
  const p = chatPanel({ ticket: ticket({ events }), diff: diffFiles(DIFF), memory: { digest: DIGEST }, now: NOW });
  assert.deepEqual(p.changes.files.map((f) => [f.status, f.path, f.add, f.del]), [["A", "src/limit.ts", 2, 0], ["M", "src/app.ts", 1, 1]]);
  assert.equal(p.changes.total, "2 · +3 −1");
  assert.equal(p.digest.note, null);
  assert.match(p.digest.age, /updated/);
  assert.deepEqual(p.events.map((e) => e.text), ["event 6", "event 5", "event 4", "event 3"]); // newest first, four
  // While read, on failure, before a start, on sample data, and with no digest yet.
  assert.equal(chatPanel({ ticket: ticket(), diff: null, memory: null, now: NOW }).changes.note, "Reading the diff…");
  assert.equal(chatPanel({ ticket: ticket(), diff: null, memory: null, now: NOW }).digest.note, "Reading the digest…");
  assert.equal(chatPanel({ ticket: ticket(), diff: { error: "No diff: x" }, memory: { error: "Couldn't read" }, now: NOW }).changes.note, "No diff: x");
  assert.equal(chatPanel({ ticket: ticket({ state: "queued" }), diff: null, memory: null, now: NOW }).changes.note, "No changes: it hasn't started.");
  assert.match(chatPanel({ ticket: ticket(), diff: null, memory: null, daemon: false, now: NOW }).digest.note, /^Sample data/);
  assert.equal(chatPanel({ ticket: ticket(), diff: diffFiles(""), memory: { digest: null }, now: NOW }).digest.note, "No digest yet.");
  assert.equal(chatPanel({ ticket: ticket({ id: 413 }), diff: null, memory: { digest: DIGEST }, now: NOW }).digest.note, "Inherited from #412.");
});

// The V2 page on Chat with the panel, against fake-gpui: what it draws and where its clicks go.
const { TicketV2 } = await import("../mods/factory-ticket/v2.js");
const { diffFiles } = await import("../lib/ticketv2.js");
function chatPage({ width = 1400, panel = null, prep = () => {}, tweak = {} } = {}) {
  const s = { ...structuredClone(status), source: "daemon", ui: { v2: true } };
  fake.status = s;
  fake.shared = panel == null ? {} : { [PANEL_KEY]: panel };
  const v2 = new TicketV2();
  v2.init();
  v2.chatW = width;
  const tk = { ...s.tickets.find((x) => x.id === 412), ...tweak };
  v2.diffFor = 412; v2.diff = { ...diffFiles(DIFF), raw: DIFF };
  v2.memoryKey = "skip"; v2.memory = { id: 412, key: "skip", digest: DIGEST };
  v2.loaded = { "412:running": Date.now() }; // the CLI was just read
  prep(v2);
  const pg = { files: {}, tab: "1", view: "chat", handle: cx.focus_handle(), refresh() {} };
  const draw = () => {
    v2.memoryKey = "412:" + (tk.events?.length ?? 0) + ":" + (tk.events?.at(-1)?.at ?? ""); // as loaded: no CLI
    const all = find(v2.render(pg, tk, s, cx), () => true);
    return { all, ids: new Set(all.map(({ n }) => n.calls.id?.[0]).filter(Boolean)), words: all.map(({ n }) => text(n)).join("\n") };
  };
  return { v2, pg, draw, click: (all, id) => all.find(({ n }) => n.calls.id?.[0] === id).n.calls.on_click[0]({}, cx) };
}

test("Chat with the panel: Changes (a click opens that file's diff), the digest with Edit on Memory, the journal", async () => {
  const { pg, draw, click, v2 } = chatPage();
  let { all, ids, words } = draw();
  // Chat first: the banner and the stage strip above the chat, the run panel's tabs beside it; Blueprint shows first.
  for (const id of ["chat-view", "chat-panel", "turn-banner", "chat-strip", "run-stages", "run-plan"]) assert.ok(ids.has(id), id);
  for (const tab of RUN_TABS) assert.ok(ids.has(`run-tab-${tab.id}`), tab.id);
  assert.match(words, /1 agent working/);
  assert.ok(!ids.has("panel-changes"));
  // Its clicks keep focus in the chat's box: the panel stops the page's own mouse-down focus.
  const node = (id) => all.find(({ n }) => n.calls.id?.[0] === id).n;
  for (const id of ["chat-view", "chat-panel"]) assert.equal(node(id).calls.on_mouse_down?.[0], "left", id);
  click(all, "run-tab-changes");
  ({ all, ids, words } = draw());
  for (const id of ["panel-changes", "chg-0", "chg-1"]) assert.ok(ids.has(id), id);
  assert.match(words, /src\/limit\.ts/);
  assert.match(words, /\+2/);
  click(all, "run-tab-memory");
  ({ all, ids, words } = draw());
  for (const id of ["panel-memory", "digest-sec-0", "edit-on-memory"]) assert.ok(ids.has(id), id);
  assert.match(words, /Current state/);
  assert.match(words, /S2 middleware half done/);
  click(all, "run-tab-activity");
  ({ all, ids } = draw());
  for (const id of ["panel-journal", "pev-0", "run-checks"]) assert.ok(ids.has(id), id);
  click(all, "run-tab-brief");
  ({ all, ids } = draw());
  for (const id of ["run-ask", "run-questions"]) assert.ok(ids.has(id), id);
  click(all, "run-tab-changes");
  ({ all } = draw());
  // The sidebar reads which view shows: written from a task after the frame.
  const now = { ...cx, spawn: (f) => f({ ...cx, timer: { after: (_ms, fn) => fn() } }) };
  v2.publishing = null; // the first frame's task never ran here (fake cx.spawn)
  v2.render(pg, { ...fake.status.tickets.find((x) => x.id === 412) }, fake.status, now);
  await new Promise((done) => setImmediate(done));
  assert.equal(fake.shared[VIEW_KEY], "chat");
  // A file name opens the file popup (a window over the page), not the page's Diff view.
  fake.overlays = [];
  click(all, "chg-1");
  assert.equal(pg.view, "chat");
  assert.equal(fake.overlays.length, 1);
  assert.deepEqual([fake.overlays[0].mod, fake.overlays[0].kind, fake.overlays[0].props.id, fake.overlays[0].props.path], ["factory-file", "window", 412, "src/app.ts"]);
  // The Diff view still shows one file alone, with All files to go back.
  v2.diffFile = { id: 412, path: "src/app.ts" }; pg.view = "diff";
  ({ all, ids, words } = draw());
  assert.ok(ids.has("diff-all"));
  assert.match(words, /src\/app\.ts · \+1 −1/);
  assert.doesNotMatch(words, /export const a/); // src/limit.ts's lines aren't shown
  click(all, "diff-all");
  ({ words } = draw());
  assert.match(words, /export const a/);
  // Leaving Diff drops the one-file focus.
  click(all, "diff-all");
  pg.view = "chat";
  draw();
  assert.equal(v2.diffFile, null);
  // Edit on Memory: Overview › Memory.
  pg.runTab = "memory";
  ({ all } = draw());
  fake.overlays = [];
  click(all, "memory-file-digest.md");
  assert.deepEqual([fake.overlays[0]?.mod, fake.overlays[0]?.props.path], ["factory-file", "digest.md"]);
  click(all, "edit-on-memory");
  assert.deepEqual([pg.view, pg.tab], ["overview", "6"]);
});

test("the panel folds away on a narrow window, stays shut once closed, and × closes it", () => {
  assert.ok(!chatPage({ width: PANEL_MIN - 100 }).draw().ids.has("chat-panel"));
  assert.ok(!chatPage({ panel: false }).draw().ids.has("chat-panel"));
  const { draw, click } = chatPage({ panel: true });
  const { all, ids } = draw();
  assert.ok(ids.has("chat-panel"));
  click(all, "panel-close");
  assert.equal(fake.shared[PANEL_KEY], false);
  assert.ok(!draw().ids.has("chat-panel"));
});

test("a sidebar click's ask switches the page to Chat once", () => {
  const { pg, draw } = chatPage({ prep: () => {} });
  pg.view = "overview";
  fake.shared[OPEN_KEY] = { id: 412, view: "chat", at: Date.now() };
  draw();
  assert.equal(pg.view, "chat");
  pg.view = "overview"; // you switch back: the same ask doesn't pull you to Chat again
  draw();
  assert.equal(pg.view, "overview");
});

test("the chat's head has Changes, which toggles the page's panel; factory-chat's own page has none", () => {
  const on = chat(props({ panel: { open: true, folded: false } }));
  assert.ok(on.ids.has("panel-toggle"));
  fake.shared = {};
  const head = find(on.v.render(cx), (n) => n.calls.id?.[0] === "panel-toggle")[0].n;
  head.calls.on_click[0]({}, cx);
  assert.equal(fake.shared[PANEL_KEY], false);
  assert.ok(!chat(props()).ids.has("panel-toggle"));
});

// The sidebar's real render(): the chat-unread marker, and where a row's click goes.
const { default: FactoryTickets } = await import("../mods/factory-tickets/main.js");
function sidebar({ v2 = true, page = "ticket", view = "chat", seen = {}, sizes = {} } = {}) {
  const s = structuredClone(status);
  s.ui = { v2 };
  s.tickets.find((x) => x.id === 412).transcript = "/p/412.jsonl";
  fake.status = s;
  fake.layout = { id: "root", children: [{ id: "pages", active: page, children: [] }] };
  fake.shared = { [VIEW_KEY]: view, "factory.chat.seen": seen };
  const sb = new FactoryTickets();
  sb.init({}, cx);
  sb.sizes = sizes;
  const all = find(sb.render(), () => true);
  return { all, ids: new Set(all.map(({ n }) => n.calls.id?.[0]).filter(Boolean)), click: (id) => all.find(({ n }) => n.calls.id?.[0] === id).n.calls.on_click[0]({}, cx) };
}

test("sidebar: a grown transcript marks its row; a thread click opens the ticket on Chat while Chat shows", () => {
  const seen = { 412: { file: "/p/412.jsonl", size: 100 } };
  assert.ok(sidebar({ seen, sizes: { "/p/412.jsonl": 180 } }).ids.has("unread-t-412"));
  assert.ok(!sidebar({ seen, sizes: { "/p/412.jsonl": 100 } }).ids.has("unread-t-412"));
  assert.ok(!sidebar({ v2: false, seen, sizes: { "/p/412.jsonl": 180 } }).ids.has("unread-t-412")); // gate off: nothing
  sidebar().click("t-421");
  assert.equal(Object.values(fake.shared["factory.picked"])[0], 421);
  assert.equal(fake.shared[OPEN_KEY].view, "chat");
  assert.equal(fake.shared[OPEN_KEY].id, 421);
  sidebar({ view: "overview" }).click("t-412");
  assert.equal(Object.values(fake.shared["factory.picked"])[0], 412);
  assert.equal(fake.shared[OPEN_KEY], undefined); // as today: no ask
  sidebar({ v2: false }).click("t-412");
  assert.equal(fake.shared[OPEN_KEY], undefined);
});

// Your own session on the ticket (daemon/chat.ts): a "chat" stage row.
const OWN = { id: 4, stage: "chat", agent: "chat", terminal: "t8", started_at: "2026-11-20T12:00:00Z", ended_at: null, claude_session: "dddd", transcript: "/p/dddd.jsonl", paused_ticket: 1 };

test("your session: Open on a started ticket, Close once it's open, none before a worktree or on sample data", () => {
  const ended = ROWS.map((r) => ({ ...r, ended_at: r.ended_at ?? "2026-11-20T11:30:00Z" }));
  const paused = ticket({ state: "paused", terminal: "t8", stage: "implement", agent: "chat" });
  const list = chatSessions([...ended, OWN], paused, NOW);
  assert.equal(list.at(-1).label, "your session · 1 · Nov 20");
  assert.equal(list.at(-1).agent, "your session");
  assert.equal(pickSession(list).id, 4); // the chat follows it: it's the ticket's terminal
  assert.deepEqual(chatTarget(paused, pickSession(list), { sessions: list }).terminal, "t8");
  assert.deepEqual(ownChat(paused, list), { action: "close", args: ["chat", "412", "--close"], label: "Close your session", tip: "End your session; the blueprint resumes where it paused" });
  const running = ownChat(ticket(), chatSessions(ROWS, ticket(), NOW));
  assert.deepEqual(running.args, ["chat", "412"]);
  assert.equal(running.label, "Your session");
  assert.match(running.tip, /blueprint pauses until you close it/);
  assert.doesNotMatch(ownChat(ticket({ state: "parked", terminal: null }), []).tip, /pauses/);
  assert.equal(ownChat(ticket({ state: "queued" }), []), null);
  assert.equal(ownChat(ticket(), [], false), null);
});

test("the switcher ends in + for your session, which becomes Close your session once it's open", () => {
  const fresh = chat(props());
  assert.ok(fresh.ids.has("own-session"));
  assert.ok(!fresh.ids.has("own-close"));
  assert.match(fresh.words, /\+/);
  const paused = ticket({ state: "paused", terminal: "t8" });
  const { words } = chat(props({ ticket: { id: 412, terminal: "t8", state: "paused" }, sessions: chatSessions([...ROWS.map((r) => ({ ...r, ended_at: r.ended_at ?? "2026-11-20T11:30:00Z" })), OWN], paused, NOW) }));
  assert.match(words, /Close your session/);
  const open = chat(props({ ticket: { id: 412, terminal: "t8", state: "paused" }, sessions: chatSessions([...ROWS.map((r) => ({ ...r, ended_at: r.ended_at ?? "2026-11-20T11:30:00Z" })), OWN], paused, NOW) }));
  assert.ok(open.ids.has("own-close") && !open.ids.has("own-session"));
  assert.ok(!chat(props({ daemon: false })).ids.has("own-session"));
});

test("the composer: /btw and /side open the side chat, a lone / is dropped, anything else goes to the terminal", () => {
  assert.deepEqual(composerRoute("/btw what changed?"), { kind: "side", question: "what changed?" });
  assert.deepEqual(composerRoute("/side"), { kind: "side", question: "" });
  assert.deepEqual(composerRoute(" / "), { kind: "none" });
  assert.deepEqual(composerRoute(""), { kind: "none" });
  for (const c of ["/model", "/model opus", "/agents", "/review-pr 12", "/pstack:how where is auth checked?", "/btwx", "!git status"]) assert.deepEqual(composerRoute(c), { kind: "send", text: c, note: true });
  assert.deepEqual(composerRoute("add a test"), { kind: "send", text: "add a test", note: false });
});

test("your session: slash commands reach its terminal as typed, it opens ready, and Open in terminal peeks it", () => {
  const paused = ticket({ state: "paused", terminal: "t8" });
  const sessions = chatSessions([...ROWS.map((r) => ({ ...r, ended_at: r.ended_at ?? "2026-11-20T11:30:00Z" })), OWN], paused, NOW);
  const { v, ids, words } = chat(props({ ticket: { id: 412, terminal: "t8", state: "paused" }, sessions }), { lines: [], terminals: [{ address: "t8", status: "idle" }] });
  assert.ok(ids.has("own-terminal") && ids.has("composer"));
  assert.match(words, /Your session is ready\. Type a message, or any Claude command: \/model, \/agents, a skill\./);
  assert.match(words, /Open in terminal/);
  // A stage agent's session has no such button.
  assert.ok(!chat(props(), { terminals: [{ address: "t7", status: "idle" }] }).ids.has("own-terminal"));
  const now = { ...cx, spawn: (f) => f(now) };
  fake.hc = [];
  for (const c of ["/model", "/agents", "/pstack:how where is auth checked?", "/side"]) {
    let value = c;
    v.input = { value: () => value, set_value: (x) => { value = x; }, focus() {}, on() {} };
    v.send(now);
  }
  assert.deepEqual(fake.hc, [["send", "t8", "/model"], ["send", "t8", "/agents"], ["send", "t8", "/pstack:how where is auth checked?"]]);
  assert.equal(v.side.open, true); // /side opened the side chat instead
  assert.equal(v.pending.length, 0); // commands are notes, not message bubbles
  fake.hc = null;
  // /model's picker, left on screen while the session is idle, is answered from the chat.
  const picker = [" Select model", " Switch between Claude models.", "", " ❯ 1. Default (recommended) ✔  Opus for most usage", "   2. Sonnet                   Best for everyday tasks", "   3. Haiku                    Fastest for quick answers", "", " Enter to confirm · Esc to exit"].join("\n");
  const menu = chat(props({ ticket: { id: 412, terminal: "t8", state: "paused" }, sessions }), { lines: [], terminals: [{ address: "t8", status: "idle" }], prep: (x) => { x.screen = picker; x.idleAsk = "menu"; } });
  for (const id of ["question", "choice-0", "choice-1", "choice-2", "key-esc", "q-terminal"]) assert.ok(menu.ids.has(id), id);
  assert.match(menu.words, /Sonnet/);
});

test("the picked ticket is per factory: switching away and back keeps each one's pick", async () => {
  const { pickTicket, pickedTicket } = await import("../lib/store.js");
  const show = (root) => { fake.root = root; };
  show("/f/api");
  pickTicket(412);
  show("/f/web");
  assert.equal(pickedTicket(), null); // another factory: its own pick, not #412
  pickTicket(10001);
  show("/f/api");
  assert.equal(pickedTicket(), 412);
  show("/f/web");
  assert.equal(pickedTicket(), 10001);
  fake.root = null;
});

test("lead helpers: the gate, the message to the lead, the per-PR diff", () => {
  const on = { ui: { v2: true }, ticket_lead: { enabled: true }, factory: { repo: "acme/api" } };
  assert.ok(leadOn(on)); assert.ok(!leadOn({ ...on, ticket_lead: { enabled: false } })); assert.ok(!leadOn({ ...on, ui: { v2: false } })); assert.ok(!leadOn({ ui: { v2: true } }));
  assert.equal(leadStatus({ ui: { v2: true } }), null);
  assert.deepEqual(leadStatus(on), { on: true, text: "ON" });
  assert.equal(leadStatus({ ...on, ticket_lead: { enabled: false } }).on, false);
  assert.match(leadStatus({ ...on, ui: { v2: false } }).text, /ui\.v2/);
  assert.deepEqual(leadSend({ id: 5 }, on, " skip S3 "), ["ask", "acme/api:lead", "skip S3", "--ticket", "5", "--from", "you"]);
  assert.equal(leadSend({ id: 5 }, on, "  "), null);
  const t = { id: 5, prs: [{ repo: "acme/api", number: 7 }, { repo: "acme/web", number: 9 }] };
  assert.deepEqual(diffPrs(t, on).map((p) => p.number), [7, 9]);
  assert.equal(diffPrs(t, { ...on, ticket_lead: { enabled: false } }), null);
  assert.equal(diffPrs({ id: 5, prs: [t.prs[0]] }, on), null);
  assert.deepEqual(diffArgs(t, 9), ["diff", "5", "--pr", "9"]);
  assert.deepEqual(diffArgs(t), ["diff", "5"]);
  assert.deepEqual(leadEvents({ events: [{ kind: "lead-idle", text: "x" }, { kind: "ask", text: "babysitter asked" }, { kind: "ask", text: "you asked a" }] }).map((e) => e.text), ["x", "you asked a"]);
});

test("the V2 page opens on Chat; without the gate there are no views and Overview stays", () => {
  assert.equal(defaultView(ticketViews({ ui: { v2: true } })), "chat");
  assert.equal(defaultView(ticketViews({ ui: { v2: false } })), "overview");
  assert.equal(defaultView(null), "overview");
});

test("the banner says whose turn it is, from ticketKind and the ticket's data", () => {
  const asks = { id: 1, state: "running", terminal: "t1", agent: "builder", needs: { kind: "attention", text: "?" } };
  assert.deepEqual(turnBanner(asks), { text: "builder is waiting for you", tone: "ask" });
  assert.equal(turnBanner({ id: 1, state: "parked", questions: [{}], needs: { kind: "question" } }).text, "Parked on a question · waiting on you");
  assert.deepEqual(turnBanner({ id: 1, state: "parked", needs: { kind: "stop" } }), { text: "Parked on a hard stop · waiting on you", tone: "ask" });
  assert.deepEqual(turnBanner({ id: 1, state: "running", terminal: "t1" }), { text: "1 agent working", tone: "work" });
  assert.equal(turnBanner({ id: 1, state: "running", terminal: "t1" }, 2).text, "2 agents working");
  assert.deepEqual(turnBanner({ id: 1, state: "ready" }), { text: "Nothing is running · your merge", tone: "ask" });
  assert.deepEqual(turnBanner({ id: 1, state: "queued" }), { text: "Queued · nothing is running yet", tone: "idle" });
  assert.equal(turnBanner({ id: 1, state: "merged" }).tone, "idle");
  assert.equal(turnBanner({ id: 1, state: "paused" }).tone, "ask");
  assert.deepEqual(turnBanner(null), { text: "Nothing is running", tone: "idle" });
});

test("the run panel has the five tabs, falling back to Blueprint", () => {
  assert.deepEqual(RUN_TABS.map((x) => x.title), ["Blueprint", "Activity", "Brief", "Memory", "Changes", "Sessions"]);
  assert.equal(runTab("memory").id, "memory");
  assert.equal(runTab(undefined).id, "blueprint");
});

test("a page with no view picked opens on Chat with the banner; V2_UI off keeps Overview", () => {
  const { pg, draw } = chatPage();
  pg.view = undefined;
  const { ids, words } = draw();
  assert.ok(ids.has("chat-view") && ids.has("turn-banner"));
  assert.match(words, /agent working/);
  assert.ok(!ids.has("overview"));
});

test("Your move: an agent question offers its options, a text box that sends, and the ask buttons", () => {
  const t = { id: 1, state: "running", stage: "implement", agent: "S2", terminal: "w1", needs: { kind: "attention", text: "Which db?" } };
  const m = yourMove(t, { question: { question: "Which db?", options: [{ n: 1, label: "pg" }] } });
  assert.equal(m.kind, "asks");
  assert.equal(m.title, "S2 asks you");
  assert.equal(m.reason, "Which db?");
  assert.equal(m.options.length, 1);
  assert.equal(m.input.submit, "Send");
  assert.ok(m.buttons.some((b) => b.id === "answer" && b.action.kind === "terminal"));
});

test("Your move: a parked ticket says hard stop or question, and answers with Answer & resume", () => {
  const stop = yourMove({ id: 1, state: "parked", stage: "implement", needs: { kind: "stop", text: "Hard stop: loop" } });
  assert.equal(stop.kind, "parked");
  assert.equal(stop.title, "Parked on a hard stop");
  assert.equal(stop.reason, "Hard stop: loop");
  assert.equal(stop.input.submit, "Answer & resume");
  assert.match(stop.input.hint, /Restarts implement/);
  assert.ok(stop.buttons.some((b) => b.action.kind === "answer") && stop.buttons.some((b) => b.action.kind === "drop"));
  const q = yourMove({ id: 1, state: "parked", needs: { kind: "question" } }, { waiting: [{ label: "A", text: "x?" }, { label: "B", text: "y?" }] });
  assert.equal(q.title, "Parked on a question");
  assert.equal(q.reason, "A · x?\nB · y?");
});

test("Your move: a ready ticket offers merge (PR) or accept (no PR), send back, no text box", () => {
  const pr = yourMove({ id: 1, state: "ready", pr: 5, repos: [] });
  assert.equal(pr.kind, "ready");
  assert.equal(pr.input, null);
  assert.match(pr.title, /PR is ready/);
  assert.ok(pr.buttons.some((b) => b.id === "merge") && pr.buttons.some((b) => b.id === "send-back"));
  const none = yourMove({ id: 1, state: "ready" });
  assert.ok(none.buttons.some((b) => b.id === "accept") && !none.buttons.some((b) => b.id === "merge"));
});

test("Your move: nothing for the person means no card", () => {
  for (const state of ["running", "queued", "merged", "closed", "paused"]) assert.equal(yourMove({ id: 1, state }), null, state);
  assert.equal(yourMove(null), null);
});

test("Your move: the end step's label and name come from the blueprint; no PR step means no PR wording", () => {
  const st = (id, extra = {}) => ({ id, runs: 0, next: [], ...extra });
  const bp = { start: "build", stages: [st("build", { next: ["publish"] }), st("publish", { gate: "human", label: "Publish v1.8.0", next: ["end"] })] };
  const m = yourMove({ id: 1, state: "ready", pr: 5, repos: [] }, { blueprint: bp });
  assert.equal(m.title, "publish is ready for you");
  assert.doesNotMatch(`${m.title} ${m.reason}`, /PR|merge/i);
  assert.ok(m.buttons.some((b) => b.id === "accept" && b.label === "Publish v1.8.0"));
  assert.ok(!m.buttons.some((b) => b.id === "merge"));
  const plain = yourMove({ id: 1, state: "ready" }, { blueprint: { start: "a", stages: [st("a", { next: ["end"] })] } });
  assert.equal(plain.title, "a is ready for you");
  assert.equal(plain.buttons.find((b) => b.id === "accept").label, "Accept");
  const withPr = yourMove({ id: 1, state: "ready", pr: 5, repos: [] }, { blueprint: { start: "pr", stages: [st("pr", { gate: "human", next: ["end"] })] } });
  assert.match(withPr.title, /PR is ready/);
  assert.ok(withPr.buttons.some((b) => b.id === "merge"));
  // no blueprint: today's wording
  assert.match(yourMove({ id: 1, state: "ready", pr: 5, repos: [] }).title, /PR is ready/);
});

test("daemon actions: only what the factory did on its own, newest first, each a quiet line with its actor", () => {
  const ev = [
    { kind: "stage", text: "entered build", at: "2026-11-21T09:00:00Z" },
    { kind: "recover-restart", text: "restarted build (1 of 2): silent for 20+ minutes", at: "2026-11-21T09:10:00Z", who: "daemon" },
    { kind: "conflict", text: "acme#4: merge conflicts, sent back to rebase", at: "2026-11-21T09:20:00Z" },
    { kind: "restart", text: "restarted build (run 3)", at: "2026-11-21T09:30:00Z", who: "you" },
    { kind: "recovery-parked", text: "parked: gave up", at: "2026-11-21T09:40:00Z", who: "daemon" },
  ];
  const a = daemonActions(ev, Date.parse("2026-11-21T10:00:00Z"), 10);
  assert.deepEqual(a.map((x) => x.kind), ["recovery-parked", "restart", "conflict", "recover-restart"]);
  assert.equal(a[3].line, "daemon restarted build (1 of 2): silent for 20+ minutes · nothing for you to do");
  assert.equal(a[2].who, "daemon"); // an old row with no actor gets its kind's usual one
  assert.equal(a[1].line, "restarted build (run 3)"); // your own action isn't told back as the daemon's
  assert.match(a[0].line, /it needs you$/);
  assert.equal(a[0].mark, "⏸");
  assert.equal(daemonActions(ev, 0, 2).length, 2);
  assert.deepEqual(daemonActions(undefined), []);
});

test("Sessions tab: the factory's and your own, live first, yours badged, Attach only on a live one", () => {
  const rows = [...ROWS.map((r) => ({ ...r, usd: r.id === 2 ? 1.5 : null })), { ...OWN, id: 4 }, { id: 5, stage: "lead", agent: "lead", terminal: "t1", started_at: "2026-11-20T08:00:00Z", ended_at: "2026-11-20T08:10:00Z" }];
  const list = sessionRows(rows, NOW);
  assert.deepEqual(list.map((x) => x.id), [4, 3, 2, 1, 5]);
  assert.deepEqual(list.map((x) => x.state), ["live", "live", "ended", "ended", "ended"]);
  assert.deepEqual(list.filter((x) => x.badge).map((x) => [x.id, x.badge, x.name]), [[4, "yours", "your session"]]);
  assert.deepEqual(list.map((x) => x.attach), ["t8", "t7", null, null, null]);
  assert.equal(list.find((x) => x.id === 2).cost, "$1.50");
  assert.equal(list.find((x) => x.id === 3).name, "builder · implement");
  assert.deepEqual(sessionRows(null), []);
});

test("+ Session uses factory chat; none while yours is open, before a worktree, or on sample data", () => {
  assert.deepEqual(newSession(ticket(), ROWS), { action: "open", args: ["chat", "412"], label: "+ Session", tip: ownChat(ticket(), []).tip });
  assert.equal(newSession(ticket(), [...ROWS, OWN]), null);
  assert.equal(newSession(ticket({ state: "queued" }), []), null);
  assert.equal(newSession(ticket(), ROWS, false), null);
});

test("the composer's To: list includes your own live session, and the chat types into it", () => {
  const paused = ticket({ state: "paused", terminal: "t8" });
  const ended = ROWS.map((r) => ({ ...r, ended_at: r.ended_at ?? "2026-11-20T11:30:00Z" }));
  const to = composerTargets([...ended, OWN], paused);
  assert.deepEqual(to.map((x) => [x.id, x.own, x.terminal]), [[4, true, "t8"]]);
  const list = chatSessions([...ended, OWN], paused, NOW);
  assert.equal(chatTarget(paused, pickSession(list), { sessions: list }).terminal, "t8");
});

test("the Sessions tab draws the rows, Attach, yours badge and + Session; Close once yours is open", () => {
  const { pg, draw, click, v2 } = chatPage();
  draw(); // the host reads the sessions on its first frame; no CLI here, so give it its rows after
  v2.chat.rows = [...ROWS, OWN].map((r, i) => (i === 3 ? { ...r, ended_at: "2026-11-20T12:30:00Z" } : r));
  pg.runTab = "sessions";
  let { ids, words } = draw();
  assert.ok(ids.has("run-sessions") && ids.has("sess-new") && ids.has("sess-attach-3"));
  assert.ok(!ids.has("sess-close") && !ids.has("sess-attach-4"));
  assert.match(words, /builder · implement/);
  v2.chat.rows = [...ROWS, OWN];
  ({ ids, words } = draw());
  assert.match(words, /yours/);
  assert.ok(ids.has("sess-close") && !ids.has("sess-new"));
});

test("lead sleeps: text and wake count only in sleep mode", () => {
  const on = { ui: { v2: true }, ticket_lead: { enabled: true, mode: "sleep" } };
  const ev = (kind) => ({ kind, text: kind, at: "2026-11-30T10:00:00Z" });
  assert.equal(leadSleep({ ui: { v2: true }, ticket_lead: { enabled: true } }, { events: [] }), null);
  assert.equal(leadSleep({ ...on, ui: { v2: false } }, { events: [] }), null);
  assert.equal(LEAD_ASLEEP, "Ticket lead asleep · wakes when you send");
  assert.deepEqual(leadSleep(on, { events: [] }), { asleep: true, wakes: 0, text: LEAD_ASLEEP, memory: "Lead woke 0 times" });
  const woke = leadSleep(on, { events: [ev("lead-wake"), ev("lead-sleep"), ev("lead-wake")] });
  assert.equal(woke.asleep, false); assert.equal(woke.wakes, 2); assert.equal(woke.memory, "Lead woke 2 times");
  assert.equal(leadSleep(on, { events: [ev("lead-wake"), ev("lead-sleep")] }).text, LEAD_ASLEEP);
  assert.equal(leadSleep(on, { events: [ev("lead-wake")] }).memory, "Lead woke 1 time");
});

const blank = (o = {}) => ({ id: 10071, title: "Add CSV export", state: "queued", blueprint: "feature", terminal: null, stage: null, events: [{ kind: "created", text: "you added a goal", at: "2026-11-30T10:00:00Z" }], ...o });
const groomedEv = { kind: "groomed", text: "groomed: runs the quick blueprint", at: "2026-11-30T10:05:00Z", who: "triage" };

test("a blank ticket offers Talk it through (groom) and Already groomed (start), and no duplicate third button", () => {
  assert.ok(blankStart(blank()));
  const p = startPaths(blank());
  assert.deepEqual(p.map((x) => [x.label, x.args]), [["Talk it through", ["groom", "10071"]], ["Already groomed", ["start", "10071"]]]);
  for (const t of [blank({ state: "running", stage: "plan" }), blank({ state: "grooming" }), blank({ events: [groomedEv] }), blank({ terminal: "t1" }), null]) assert.equal(startPaths(t), null);
});

test("no blueprint until triage picks: one Interview step and a note; running tickets keep theirs", () => {
  assert.equal(blueprintPicked(blank()), false);
  assert.equal(blueprintPicked(blank({ state: "grooming" })), false);
  assert.equal(blueprintPicked(blank({ events: [groomedEv] })), true);
  assert.equal(blueprintPicked(blank({ events: [{ kind: "blueprint", text: "you: picked the chore blueprint", at: "x" }] })), true);
  assert.equal(blueprintPicked(blank({ state: "running", stage: "plan" })), true);
  assert.deepEqual(interviewStrip().map((x) => [x.name, x.sub]), [["Interview", NO_PIPELINE]]);
  assert.equal(NO_PIPELINE, "steps appear once triage picks a blueprint");
});

test("triage's pick reads the groom event and GROOMING.md's reason; chips only until it starts", () => {
  const t = blank({ events: [groomedEv] });
  assert.equal(triagePick(blank(), {}), null);
  assert.deepEqual(triagePick(t, {}), { blueprint: "quick", reason: null, line: "triage picked quick", overridable: true });
  const p = triagePick(t, { "GROOMING.md": "# Triage\n\nA one-file change.\n\n## Why quick\n\nLike #10042: small and well covered.\n" });
  assert.equal(p.line, "triage picked quick: Like #10042: small and well covered.");
  assert.equal(triagePick(t, { "GROOMING.md": "# Triage\n\nA one-file change.\n" }).reason, "A one-file change.");
  assert.deepEqual(pickChips(t, p, ["quick", "feature", "maintenance"]).map((c) => c.args), [["pick", "10071", "feature"]]);
  const started = triagePick({ ...t, state: "running", stage: "plan" }, {});
  assert.equal(started.overridable, false);
  assert.deepEqual(pickChips(t, started, ["feature"]), []);
});

test("the page: a blank ticket shows the start buttons, Interview and the blueprint note; after triage, the pick row", () => {
  let { ids, words } = chatPage({ tweak: blank({ id: 412 }) }).draw();
  assert.ok(ids.has("start-groomed") && ids.has("start-talk") && !ids.has("start-factory") && !ids.has("your-move"));
  assert.match(words, /Interview/); assert.match(words, /steps appear once triage picks a blueprint/);
  assert.ok(!ids.has("run-plan"));
  assert.match(words, new RegExp(NO_BLUEPRINT.slice(0, 20)));
  ({ ids, words } = chatPage({ tweak: blank({ id: 412, events: [groomedEv] }) }).draw());
  assert.ok(!ids.has("start-paths") && ids.has("triage-pick"));
  assert.match(words, /triage picked quick/);
});

const GROOMING = `Rate-limit login: add a per-IP limiter in the auth middleware; the config already has a redis client.

## Why this blueprint
Small and contained: one middleware and its tests.

## Open questions
- Should locked-out users get an email?
- **Limit** per minute, or per hour?

## Decisions
- Q: Which store? A: redis
`;

test("the brief shows once triage is done and nothing has started, and only then", () => {
  assert.ok(briefReady(blank({ events: [groomedEv] })));
  for (const t of [blank(), blank({ state: "grooming", events: [groomedEv] }), blank({ events: [groomedEv], stage: "spec" }), blank({ events: [groomedEv], terminal: "t1" }), blank({ state: "running", events: [groomedEv] }), null]) {
    assert.equal(briefReady(t), false);
    assert.equal(briefCard(t, { "GROOMING.md": GROOMING }), null);
  }
});

test("GROOMING.md's what and open questions are picked out; Decisions answered are counted, not listed", () => {
  const p = briefParts(GROOMING);
  assert.match(p.what, /^Rate-limit login: add a per-IP limiter/);
  assert.deepEqual(p.questions, ["Should locked-out users get an email?", "Limit per minute, or per hour?"]);
  assert.equal(p.decided, 1);
  assert.deepEqual(briefParts("Just a line.\n\n## Decisions\n- none\n"), { what: "Just a line.", questions: [], decided: 0 });
  assert.deepEqual(briefParts(null), { what: null, questions: [], decided: 0 });
  assert.deepEqual(briefParts("A.\n\n## Decisions\n- Which store? \n- Mode? A: fast\n").questions, ["Which store?"]);
});

test("the brief card pushes with factory start, names the blueprint and reason, and opens GROOMING.md", () => {
  const t = blank({ events: [groomedEv] });
  const c = briefCard(t, { "GROOMING.md": GROOMING });
  assert.deepEqual(c.push.args, ["start", "10071"]);
  assert.equal(c.push.label, "Push to factory");
  assert.equal(c.blueprint, "quick");
  assert.equal(c.reason, "Small and contained: one middleware and its tests.");
  assert.equal(c.file, "GROOMING.md");
  const none = briefCard(t, {});
  assert.equal(none.file, null);
  assert.ok(none.empty);
  assert.equal(none.blueprint, "quick");
});

// ── file names open the file popup (phase 11) ──────────────────────────────

const WITH_FILES = [
  ...LINES,
  JSON.stringify({ type: "assistant", message: { id: "m3", model: "claude-opus-5-5", content: [{ type: "text", text: "I changed lib/limit.js and `src/app.ts:12`; see https://x.com/a.js" }] } }),
];

test("files on: file names in a reply are links and open the popup; other links keep default opening", () => {
  fake.status = { ...structuredClone(fake.status ?? {}), source: "daemon", tickets: [] };
  fake.overlays = [];
  const { all } = (() => { const r = chat(props({ files: true, ticket: { id: 412, title: "Rate limiter", terminal: "t7", state: "running" } }), { lines: WITH_FILES }); return { all: find(r.v.render(cx), () => true), v: r.v }; })();
  const md = all.find(({ n }) => n.kids.some((k) => typeof k === "string" && k.includes("I changed")));
  assert.ok(md, "the reply is drawn");
  const body = md.n.kids.find((k) => typeof k === "string");
  assert.match(body, /\[lib\/limit\.js\]\(factory-file:lib\/limit\.js\)/);
  assert.match(body, /\[`src\/app\.ts:12`\]\(factory-file:src\/app\.ts\)/);
  assert.match(body, / https:\/\/x\.com\/a\.js/);
  const [handler] = md.n.calls.on_link_click;
  handler("factory-file:lib/limit.js", cx);
  assert.equal(fake.overlays.length, 1);
  assert.deepEqual([fake.overlays[0].mod, fake.overlays[0].props.id, fake.overlays[0].props.path], ["factory-file", 412, "lib/limit.js"]);
});

test("files on: a tool row's file name opens the popup", () => {
  fake.status = { ...structuredClone(fake.status ?? {}), source: "daemon", tickets: [] };
  fake.overlays = [];
  const group = (v) => v.t.entries.find((e) => e.kind === "tools").key;
  const r = chat(props({ files: true, ticket: { id: 412, title: "t", terminal: "t7", state: "running" } }), { prep: (v) => v.open.add(group(v)) });
  const all = find(r.v.render(cx), () => true);
  const row = all.find(({ n }) => n.calls.id?.[0]?.startsWith("tf-"));
  assert.ok(row, "the Read row's summary is a link");
  row.n.calls.on_click[0]({}, cx);
  assert.equal(fake.overlays[0]?.props.path, "src/app.ts");
});

test("files off (V2 off, or no ticket): the chat draws no file links", () => {
  for (const p of [props({ lines: 0 }), props({ files: true, ticket: { terminal: "t7", state: "running" } })]) {
    const r = chat(p, { lines: WITH_FILES });
    const all = find(r.v.render(cx), () => true);
    assert.ok(!all.some(({ n }) => n.calls.on_link_click || n.calls.id?.[0]?.startsWith("tf-")));
    assert.doesNotMatch(r.words, /factory-file:/);
  }
});
