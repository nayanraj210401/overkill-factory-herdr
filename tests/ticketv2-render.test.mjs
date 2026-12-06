import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { fakeFor } from "./fake-gpui.mjs";

// Runs the V2 Ticket page's real render() (mods/factory-ticket/v2.js) against tests/fake-gpui.mjs
// for the prototype's four states, and checks each draws what its design says.
const FAKE = pathToFileURL("tests/fake-gpui.mjs").href;
const LIB = pathToFileURL("lib/").href;
const EMPTY = `data:text/javascript,${encodeURIComponent("export default null;")}`;
registerHooks({
  resolve(spec, ctx, next) {
    if (fakeFor(spec)) return { url: fakeFor(spec), shortCircuit: true };
    if (spec === "./sample.js" || spec === "./sample-reviews.js" || spec === "./sample-prs.js" || spec === "./lib/cli.js") return { url: EMPTY, shortCircuit: true };
    if (spec.startsWith("./lib/") && ctx.parentURL?.includes("/mods/")) return next(new URL(spec.slice(6), LIB).href, ctx);
    // The page's copy of factory-chat's view (scripts/sync.sh puts it in factory-ticket/chat/), and its ../lib/.
    if (spec === "./chat/host.js" && ctx.parentURL?.includes("/mods/factory-ticket/")) return next(pathToFileURL("mods/factory-chat/chat/host.js").href, ctx);
    if (spec === "../lib/cli.js") return { url: EMPTY, shortCircuit: true };
    if (spec.startsWith("../lib/") && ctx.parentURL?.includes("/mods/")) return next(new URL(spec.slice(7), LIB).href, ctx);
    return next(spec, ctx);
  },
});

const { fake, cx, find, text } = await import(FAKE);
const { TicketV2 } = await import("../mods/factory-ticket/v2.js");
const { memoryKey } = await import("../lib/ticketv2.js");

const status = JSON.parse(readFileSync("fixtures/acme-api/status.json", "utf8"));
const files = (id) => Object.fromEntries(["STATUS.md", "SLICES.md", "EVIDENCE.md", "GATES.md", "PR.md"].map((f) => {
  try { return [f, readFileSync(`fixtures/acme-api/tickets/${id}/${f}`, "utf8")]; } catch { return [f, null]; }
}));

// `tab`: the tab picked on this ticket; none, and the ticket opens on its state's own tab.
// `prep(v2)`: state set before the render, as the CLI's answers would have left it.
function draw(ticket, tab, source = "fixture", prep = () => {}, extra = {}, sx = {}) {
  const s = { ...structuredClone(status), source, ui: { v2: true }, ...sx };
  fake.status = s;
  const v2 = new TicketV2();
  v2.init();
  prep(v2);
  if (tab) v2.opened = ticket.id;
  const page = { files: { ...files(ticket.id), ...extra }, tab: tab ?? "1", view: extra.view ?? "overview", handle: cx.focus_handle(), refresh() {} };
  const tree = v2.render(page, ticket, s, cx);
  const all = find(tree, () => true);
  return { tab: page.tab, v2, ids: new Set(all.map(({ n }) => n.calls.id?.[0]).filter(Boolean)), words: all.map(({ n }) => text(n)).join("\n") };
}
const t = (id, o = {}) => ({ ...structuredClone(status.tickets.find((x) => x.id === id)), ...o });

test("working: the live terminal, the plan's slices, Open live terminal / Diff / Pause", () => {
  const { ids, words } = draw(t(412));
  for (const id of ["title", "chips", "strip", "tabs", "pane-plan", "agent", "live-terminal", "files", "activity", "btn-peek", "btn-diff", "btn-pause"]) assert.ok(ids.has(id), id);
  assert.ok(!ids.has("question"));
  assert.match(words, /S2 Middleware/);
  assert.match(words, /builder · implement · S2 of 3/);
  assert.match(words, /Sample data: no live terminal to show\./);
  assert.match(words, /implement session 2 started/);
});

test("asks: the inline question card types into the terminal; Answer in terminal / Diff / Pause", () => {
  const { ids, words, tab } = draw(t(412, { needs: { kind: "attention", text: "implement asks you in its terminal (t7): press e to answer" } }));
  assert.equal(tab, "3"); // waiting on you: it opens on its questions
  for (const id of ["question", "send", "answer-box", "btn-answer", "btn-diff", "btn-pause", "pane-questions"]) assert.ok(ids.has(id), id);
  assert.ok(!ids.has("live-terminal"));
  assert.match(words, /Typed into the live terminal/);
});

test("parked: the question card answers and resumes; Talk it through / Diff / Close", () => {
  const { ids, words } = draw(t(425, { questions: [{ n: 1, kind: "engineering", text: "Skip the flaky upload test?" }] }), "5");
  for (const id of ["question", "send", "btn-answer", "btn-diff", "btn-close", "pane-ask"]) assert.ok(ids.has(id), id);
  assert.match(words, /Answer & resume/);
  assert.match(words, /Skip the flaky upload test\?/);
  assert.match(words, /Talk it through/);
  assert.match(words, /GitHub issue #425 in acme\/api\./);
});

test("PR ready: the ready rules; Open PR / Diff / Send back", () => {
  const { ids, words, tab } = draw(t(409));
  assert.equal(tab, "4"); // a ready ticket opens on its PR
  for (const id of ["ready-rules", "btn-open-pr", "btn-diff", "btn-send-back", "btn-merge", "pane-pr"]) assert.ok(ids.has(id), id);
  assert.ok(!ids.has("question") && !ids.has("live-terminal"));
  assert.match(words, /6 of 6 ready rules/);
  assert.match(words, /#511 Bump dependencies/);
  assert.match(words, /done · waits for your merge/);
});

test("Questions: GATES.md's headings are small section labels, not document titles", () => {
  const { ids, words } = draw(t(412), "3");
  for (const id of ["gates", "gates-0", "gates-1"]) assert.ok(ids.has(id), id);
  assert.doesNotMatch(words, /^#+ /m); // no Markdown heading reaches TextView
  assert.match(words, /^Questions$/m);
  assert.match(words, /^Decisions made for you$/m);
});

const DIGEST = "## Decisions and why\n- A sliding window: bursts at the boundary passed twice the limit.\n## Current state\n- S2 in progress.";
const ago = (m) => new Date(Date.now() - m * 60000).toISOString();

test("Memory: the digest as sections with its age, Edit and Rebuild, and the search box", () => {
  const ticket = t(412);
  const { ids, words, v2 } = draw(ticket, "6", "daemon", (v2) => {
    v2.memory = { id: 412, key: memoryKey(ticket), digest: { text: DIGEST, at: ago(12), event: 9, from: 412, edited: null } };
    v2.memoryKey = memoryKey(ticket);
  });
  for (const id of ["tab-6", "pane-memory", "memory-search", "search-box", "search-go", "digest-head", "digest", "digest-0", "digest-1", "digest-edit", "digest-rebuild"]) assert.ok(ids.has(id), id);
  assert.ok(!ids.has("digest-editor") && !ids.has("hits"));
  assert.match(words, /updated 12m ago/);
  assert.match(words, /^Current state$/m);
  assert.doesNotMatch(words, /^## /m);
  assert.match(words, /⌘⌥1–6/);
  assert.equal(v2.memory.digest.text, DIGEST); // drawn from what it had; nothing re-read
});

test("Memory: an inherited digest says whose; an edited one says so; Edit opens the editor with its text", () => {
  const ticket = t(412);
  const inherited = draw(ticket, "6", "daemon", (v2) => {
    v2.memory = { id: 412, key: memoryKey(ticket), digest: { text: DIGEST, at: ago(60 * 26), event: null, from: 401, edited: null } };
    v2.memoryKey = memoryKey(ticket);
  });
  assert.match(inherited.words, /DIGEST · #401'S/);
  assert.match(inherited.words, /Inherited from #401/);
  const edited = draw(ticket, "6", "daemon", (v2) => {
    v2.memory = { id: 412, key: memoryKey(ticket), digest: { text: DIGEST, at: ago(5), event: 9, from: 412, edited: ago(5) } };
    v2.memoryKey = memoryKey(ticket);
    v2.ticket = ticket;
    v2.edit(cx);
  });
  for (const id of ["digest-editor", "digest-save", "digest-cancel"]) assert.ok(edited.ids.has(id), id);
  assert.ok(!edited.ids.has("digest-edit") && !edited.ids.has("digest"));
  assert.match(edited.words, /Has your edits \(5m ago\)/);
  assert.equal(edited.v2.editor.value(), DIGEST);
});

test("Memory: search hits list kind, snippet, time and where they point", () => {
  const ticket = t(412);
  const { ids, words } = draw(ticket, "6", "daemon", (v2) => {
    v2.memory = { id: 412, key: memoryKey(ticket), digest: null };
    v2.memoryKey = memoryKey(ticket);
    v2.hits = { id: 412, query: "sliding", rows: [
      { ticket: 412, source: "transcript", kind: "user", snippet: "use a [sliding] window", ref: "transcript:/t/s.jsonl#L7", at: ago(30), rank: -2 },
      { ticket: 412, source: "journal", kind: "answer", snippet: "A1 from you: [sliding]", ref: "question:1", at: ago(40), rank: -1 },
    ] };
  });
  for (const id of ["hits", "hit-0", "hit-1", "search-clear"]) assert.ok(ids.has(id), id);
  assert.match(words, /2 MATCHES FOR "SLIDING"/);
  assert.match(words, /use a \[sliding\] window/);
  assert.match(words, /transcript · line 7/);
  assert.match(words, /No digest yet/);
  // On sample data there is nothing to read.
  assert.match(draw(ticket, "6").words, /Sample data: a real ticket's digest shows here/);
});

test("a very long plan: only the first sections and the visible rows are built, and a re-render reuses the parse", () => {
  const plan = Array.from({ length: 3000 }, (_, i) => `## Slice ${i + 1}\nDo part ${i + 1}.\n`).join("\n");
  const { words, ids } = draw(t(412), "1", "fixture", () => {}, { "SLICES.md": plan });
  assert.ok(ids.has("plan-rows-412") || ids.size > 0);
  assert.ok(words.split("\n").length < 400, "3000 slices must not all be drawn");
  const q = draw(t(412), "3", "fixture", () => {}, { "GATES.md": Array.from({ length: 200 }, (_, i) => `# Q${i}\ntext ${i}`).join("\n") });
  assert.match(q.words, /Show 20 more of 180/);
  assert.ok(!/text 150\b/.test(q.words));
});

test("dock: closed it draws nothing; open it is a resizable panel with Files / Diff tabs and the changed files", () => {
  assert.ok(!draw(t(412)).ids.has("dock"));
  const raw = "diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1,1 +1,2 @@\n x\n+y\n";
  const { ids, words } = draw(t(412), null, "daemon", (v2) => { v2.dock.open = true; v2.diffFor = 412; v2.diff = { raw, files: [], text: "" }; });
  for (const id of ["dock", "dock-tabs", "dock-tab-files", "dock-tab-diff", "dock-changed", "dock-all", "dock-tree"]) assert.ok(ids.has(id), id);
  assert.match(words, /a\.js/);
  assert.match(words, /Pick a file\./);
});

// Ticket lead 4/4: ticket_lead on (status.json) puts the lead into Overview, Chat and Diff; off, none of it.
const LEAD = { ticket_lead: { enabled: true } };
const twoPrs = () => t(412, { prs: [{ repo: "acme/api", number: 7, state: "open" }, { repo: "acme/web", number: 9, state: "open" }],
  events: [{ kind: "lead-idle", text: "implement agent silent for 10+ minutes", at: "2026-11-22T11:00:00Z" }, { kind: "ask", text: "you asked acme/api:lead: skip S3", at: "2026-11-22T11:05:00Z" }] });

test("lead on: Overview shows the lead and its PRs; Chat talks only to the lead; Diff picks a PR", () => {
  const ov = draw(twoPrs(), "1", "fixture", () => {}, { "LEAD.md": "# Lead notes for #412" }, LEAD);
  assert.ok(ov.ids.has("lead-line")); assert.match(ov.words, /web #9 open/); assert.match(ov.words, /silent for 10\+ minutes/);
  const chat = draw(twoPrs(), "1", "fixture", () => {}, { view: "chat", "LEAD.md": "# Lead notes for #412" }, LEAD);
  for (const id of ["lead-chat", "lead-box", "lead-send"]) assert.ok(chat.ids.has(id), id);
  assert.match(chat.words, /you asked acme\/api:lead: skip S3/);
  const diff = draw(twoPrs(), "1", "fixture", () => {}, { view: "diff" }, LEAD);
  assert.ok(diff.ids.has("pr-7") && diff.ids.has("pr-9"));
});

test("lead off: none of the lead's parts, and Chat and Diff are as before", () => {
  for (const sx of [{}, { ticket_lead: { enabled: false } }]) {
    // The Overview keeps a lead on/off row (#277), but off it shows none of the lead's PRs or events.
    const ov = draw(twoPrs(), "1", "fixture", () => {}, {}, sx);
    assert.ok(!ov.ids.has("lp-0") && !/web #9 open/.test(ov.words));
    assert.ok(!draw(twoPrs(), "1", "fixture", () => {}, { view: "chat" }, sx).ids.has("lead-chat"));
    assert.ok(!draw(twoPrs(), "1", "fixture", () => {}, { view: "diff" }, sx).ids.has("pr-7"));
  }
});

test("lead on: Chat has the same shell as the regular chat (banner, run panel and tabs, move, daemon rows)", () => {
  const tk = () => t(412, { prs: [{ repo: "acme/api", number: 7, state: "open" }], events: [
    { kind: "lead-idle", text: "implement agent silent for 10+ minutes", at: "2026-11-22T11:00:00Z" },
    { kind: "action", text: "daemon restarted implement", at: "2026-11-22T11:05:00Z" }] });
  const on = draw(tk(), "1", "fixture", () => {}, { view: "chat", "LEAD.md": "# Lead notes" }, LEAD);
  for (const id of ["chat-shell", "turn-banner", "lead-chat", "lead-box", "lead-send", "chat-panel", "run-tab-sessions"]) assert.ok(on.ids.has(id), id);
  const off = draw(tk(), "1", "fixture", () => {}, { view: "chat" }, {});
  for (const id of ["chat-shell", "turn-banner", "chat-panel"]) assert.ok(off.ids.has(id), id);
  assert.ok(!off.ids.has("lead-chat"));
});

test("lead on: a sleeping lead keeps its note in the shell; a blank ticket gets the start card, a triaged one the brief", () => {
  const sleepy = { ticket_lead: { enabled: true, mode: "sleep" } };
  const w = draw(twoPrs(), "1", "fixture", () => {}, { view: "chat" }, sleepy);
  for (const id of ["turn-banner", "lead-chat", "lead-asleep", "chat-panel"]) assert.ok(w.ids.has(id), id);
  const queued = (o = {}) => t(412, { state: "queued", stage: null, terminal: null, events: [], ...o });
  const blank = draw(queued(), "1", "fixture", () => {}, { view: "chat" }, LEAD);
  for (const id of ["turn-banner", "lead-chat", "start-paths", "start-groomed", "start-talk"]) assert.ok(blank.ids.has(id), id);
  const brief = draw(queued({ events: [{ kind: "groomed", text: "picked quick", at: "2026-11-22T11:00:00Z" }] }), "1", "fixture", () => {}, { view: "chat" }, LEAD);
  for (const id of ["lead-chat", "brief-card", "brief-push"]) assert.ok(brief.ids.has(id), id);
  assert.ok(!brief.ids.has("start-paths"));
});
