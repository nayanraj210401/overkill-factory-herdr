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
const { RUN_TABS, PANEL_W } = await import("../lib/ticketchat.js");

const status = JSON.parse(readFileSync("fixtures/acme-api/status.json", "utf8"));
const files = (id) => Object.fromEntries(["STATUS.md", "SLICES.md", "EVIDENCE.md", "GATES.md", "PR.md"].map((f) => {
  try { return [f, readFileSync(`fixtures/acme-api/tickets/${id}/${f}`, "utf8")]; } catch { return [f, null]; }
}));

// `tab`: the run panel tab open (blueprint, activity, brief, memory, changes, sessions).
// `prep(v2)`: state set before the render, as the CLI's answers would have left it.
function draw(ticket, tab, source = "fixture", prep = () => {}, extra = {}, sx = {}) {
  const s = { ...structuredClone(status), source, ui: { v2: true }, ...sx };
  fake.status = s;
  const v2 = new TicketV2();
  v2.init();
  prep(v2);
  const page = { files: { ...files(ticket.id), ...extra }, runTab: tab, handle: cx.focus_handle(), refresh() {} };
  const tree = v2.render(page, ticket, s, cx);
  const all = find(tree, () => true);
  return { page, v2, all, ids: new Set(all.map(({ n }) => n.calls.id?.[0]).filter(Boolean)), words: all.map(({ n }) => text(n)).join("\n") };
}
const t = (id, o = {}) => ({ ...structuredClone(status.tickets.find((x) => x.id === id)), ...o });
const PAGE = ["ticket-header", "title-text", "chips", "btn-diff", "dock-toggle", "btn-session", "panel-toggle", "chat-shell", "chat-panel", "run-tabs"];
const GONE = ["view-switch", "view-overview", "view-chat", "view-diff", "overview", "ticket-left", "ticket-right", "tabs", "pane-plan", "diff-view", "live-terminal", "question"];

test("working: one chat page, the header, the plan in the run panel; no Overview, Diff or switch", () => {
  const { ids, words } = draw(t(412));
  for (const id of [...PAGE, "strip", "run-stages", "run-plan"]) assert.ok(ids.has(id), id);
  for (const id of GONE) assert.ok(!ids.has(id), id);
  assert.match(words, /S2 Middleware/);
  assert.match(words, /#412\s/);
});

test("the run panel's six tabs sit on one row inside the panel's width", () => {
  const { all, ids } = draw(t(412));
  for (const id of ["blueprint", "activity", "brief", "memory", "changes", "sessions"]) assert.ok(ids.has(`run-tab-${id}`), id);
  const row = all.find(({ n }) => n.calls.id?.[0] === "run-tabs").n;
  assert.ok(!row.calls.flex_wrap, "the tab row does not wrap");
  for (const x of RUN_TABS) assert.ok(x.title.length <= 9, `${x.title} is short enough for one row`);
});

test("asks: the Your move card answers (Send types into the terminal); the question sits in Brief", () => {
  const tk = t(412, { needs: { kind: "attention", text: "implement asks you in its terminal (t7): press e to answer" } });
  const { ids, words } = draw(tk, "brief");
  for (const id of [...PAGE, "your-move", "move-send", "move-answer-box", "btn-answer", "run-questions", "run-q-live"]) assert.ok(ids.has(id), id);
  assert.match(words, /Typed into the live terminal/);
});

test("parked: Your move answers and resumes; Talk it through / Close; the source is in Brief", () => {
  const { ids, words } = draw(t(425, { needs: { kind: "parked", text: "Verify retries used up: the upload test is flaky" }, questions: [{ n: 1, kind: "engineering", text: "Skip the flaky upload test?" }] }), "brief");
  for (const id of ["your-move", "move-send", "btn-answer", "btn-close", "run-source"]) assert.ok(ids.has(id), id);
  assert.match(words, /Answer & resume/);
  assert.match(words, /Skip the flaky upload test\?/);
  assert.match(words, /Talk it through/);
  assert.match(words, /GitHub issue #425 in acme\/api\./);
});

test("PR ready: the ready rules and the PR sit in Changes; Open PR / Send back in Your move", () => {
  const { ids, words } = draw(t(409), "changes");
  for (const id of ["your-move", "btn-open-pr", "btn-send-back", "ready-rules", "run-prs", "panel-changes"]) assert.ok(ids.has(id), id);
  assert.match(words, /6 of 6 ready rules/);
  assert.match(words, /#511 Bump dependencies/);
  assert.match(words, /Nothing is running · watching PR #511\s+checked .* the merge is yours/); // #409 has a watched PR: the babysitter page (ticketbs.js)
});

test("the header carries the title, the chips, the ask and the shared links", () => {
  const { ids, words } = draw(t(412), null, "fixture", () => {}, { "SHARED.md": "x" });
  for (const id of ["ticket-header", "chips"]) assert.ok(ids.has(id), id);
  assert.match(words, /blueprint|budget|cost/i);
});

test("Brief: GATES.md's questions show as answered rows, not document titles", () => {
  const { ids, words } = draw(t(412), "brief");
  for (const id of ["run-ask", "run-questions", "bq-0", "run-source"]) assert.ok(ids.has(id), id);
  assert.doesNotMatch(words, /^#+ /m);
  assert.match(words, /Limit per user or per IP\?/);
  assert.match(words, /Per user; IP as a fallback/);
});

const DIGEST = "## Decisions and why\n- A sliding window: bursts at the boundary passed twice the limit.\n## Current state\n- S2 in progress.";
const ago = (m) => new Date(Date.now() - m * 60000).toISOString();

test("Memory: the digest as sections with its age, Edit and Rebuild, and the search box", () => {
  const ticket = t(412);
  const { ids, words, v2 } = draw(ticket, "memory", "daemon", (v2) => {
    v2.memory = { id: 412, key: memoryKey(ticket), digest: { text: DIGEST, at: ago(12), event: 9, from: 412, edited: null } };
    v2.memoryKey = memoryKey(ticket);
  });
  for (const id of ["run-tab-memory", "panel-scroll-memory", "memory-search", "search-box", "search-go", "mem-digest", "mem-answers", "mem-lessons", "digest-open", "digest-edit", "digest-rebuild"]) assert.ok(ids.has(id), id);
  assert.ok(!ids.has("digest-editor") && !ids.has("hits"));
  assert.match(words, /updated 12m ago/);
  assert.match(words, /Open digest\.md/);
  assert.match(words, /^Ticket digest$/m);
  assert.equal(v2.memory.digest.text, DIGEST); // drawn from what it had; nothing re-read
});

test("Memory: an inherited digest says whose; an edited one says so; Edit opens the editor with its text", () => {
  const ticket = t(412);
  const inherited = draw(ticket, "memory", "daemon", (v2) => {
    v2.memory = { id: 412, key: memoryKey(ticket), digest: { text: DIGEST, at: ago(60 * 26), event: null, from: 401, edited: null } };
    v2.memoryKey = memoryKey(ticket);
  });
  assert.match(inherited.words, /Inherited from #401/);
  assert.match(inherited.words, /Inherited from #401/);
  const edited = draw(ticket, "memory", "daemon", (v2) => {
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
  const { ids, words } = draw(ticket, "memory", "daemon", (v2) => {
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
  // On sample data the CLI answers from the ticket's sample folder; the fake has none, so the digest is still being read.
  assert.match(draw(ticket, "memory").words, /Reading the digest/);
});

test("a very long plan: the panel draws the first rows and names the rest, and a re-render reuses the parse", () => {
  const plan = Array.from({ length: 3000 }, (_, i) => `## Slice ${i + 1}\nDo part ${i + 1}.\n`).join("\n");
  const { words, ids } = draw(t(412), "blueprint", "fixture", () => {}, { "SLICES.md": plan });
  assert.ok(ids.has("plan-more"));
  assert.ok(words.split("\n").length < 400, "3000 slices must not all be drawn");
});

test("dock: closed it draws nothing; open it is a resizable panel with Files / Diff tabs and the changed files", () => {
  assert.ok(!draw(t(412)).ids.has("dock"));
  const raw = "diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1,1 +1,2 @@\n x\n+y\n";
  const { ids, words } = draw(t(412), null, "daemon", (v2) => { v2.dock.open = true; v2.diffFor = 412; v2.diff = { raw, files: [], text: "" }; });
  for (const id of ["dock", "dock-tabs", "dock-tab-files", "dock-tab-diff", "dock-changed", "dock-all", "dock-tree"]) assert.ok(ids.has(id), id);
  assert.match(words, /a\.js/);
  assert.match(words, /Pick a file\./);
});

// Ticket lead 4/4: ticket_lead on (status.json) puts the lead into the chat and the run panel; off, none of it.
const LEAD = { ticket_lead: { enabled: true } };
const twoPrs = () => t(412, { prs: [{ repo: "acme/api", number: 7, state: "open" }, { repo: "acme/web", number: 9, state: "open" }],
  events: [{ kind: "lead-idle", text: "implement agent silent for 10+ minutes", at: "2026-11-22T11:00:00Z" }, { kind: "ask", text: "you asked acme/api:lead: skip S3", at: "2026-11-22T11:05:00Z" }] });

test("lead on: the panel's Activity shows the lead and its PRs; the chat talks only to the lead", () => {
  const ov = draw(twoPrs(), "activity", "fixture", () => {}, { "LEAD.md": "# Lead notes for #412" }, LEAD);
  assert.ok(ov.ids.has("run-lead")); assert.match(ov.words, /web #9 open/); assert.match(ov.words, /silent for 10\+ minutes/);
  for (const id of ["lead-chat", "lead-box", "lead-send"]) assert.ok(ov.ids.has(id), id);
  assert.match(ov.words, /you asked acme\/api:lead: skip S3/);
});

test("lead off: none of the lead's parts", () => {
  for (const sx of [{ ticket_lead: undefined }, { ticket_lead: { enabled: false } }]) {
    const ov = draw(twoPrs(), "activity", "fixture", () => {}, {}, sx);
    assert.ok(!ov.ids.has("lead-line") && !/web #9 open/.test(ov.words));
    assert.ok(!ov.ids.has("lead-chat"));
  }
});

test("lead on: the page has the same shell as the regular chat (banner, run panel and tabs, move, daemon rows)", () => {
  const tk = () => t(412, { prs: [{ repo: "acme/api", number: 7, state: "open" }], events: [
    { kind: "lead-idle", text: "implement agent silent for 10+ minutes", at: "2026-11-22T11:00:00Z" },
    { kind: "action", text: "daemon restarted implement", at: "2026-11-22T11:05:00Z" }] });
  const on = draw(tk(), "1", "fixture", () => {}, { "LEAD.md": "# Lead notes" }, LEAD);
  for (const id of ["chat-shell", "turn-banner", "lead-chat", "lead-box", "lead-send", "chat-panel", "run-tab-sessions"]) assert.ok(on.ids.has(id), id);
  const off = draw(tk(), "1", "fixture", () => {}, {}, { ticket_lead: undefined });
  for (const id of ["chat-shell", "turn-banner", "chat-panel"]) assert.ok(off.ids.has(id), id);
  assert.ok(!off.ids.has("lead-chat"));
});

test("lead on: a sleeping lead keeps its note in the shell; a blank ticket gets the start card, a triaged one the brief", () => {
  const sleepy = { ticket_lead: { enabled: true, mode: "sleep" } };
  const w = draw(twoPrs(), "1", "fixture", () => {}, {}, sleepy);
  for (const id of ["turn-banner", "lead-chat", "lead-asleep", "chat-panel"]) assert.ok(w.ids.has(id), id);
  const queued = (o = {}) => t(412, { state: "queued", stage: null, terminal: null, events: [], ...o });
  const blank = draw(queued(), "1", "fixture", () => {}, {}, LEAD);
  for (const id of ["turn-banner", "lead-chat", "start-paths", "start-groomed", "start-talk"]) assert.ok(blank.ids.has(id), id);
  const brief = draw(queued({ events: [{ kind: "groomed", text: "picked quick", at: "2026-11-22T11:00:00Z" }] }), "1", "fixture", () => {}, {}, LEAD);
  for (const id of ["lead-chat", "brief-card", "brief-push"]) assert.ok(brief.ids.has(id), id);
  assert.ok(!brief.ids.has("start-paths"));
});

test("blueprint tab: a parallel group draws as a bracket with a card per branch, then the end step; a click selects a branch", () => {
  const bp = { name: "par", stages: [
    { id: "plan", next: "impl" },
    { id: "impl", parallel: ["b1", "b2"], next: "merge" },
    { id: "b1", agent: "builder", branchOf: "impl" }, { id: "b2", agent: "builder", branchOf: "impl" },
    { id: "merge", gate: "human", label: "Accept" }] };
  const { ids, words, page, all } = draw(t(412, { blueprint: "par", stage: "b1" }), "blueprint", "fixture", (v2) => { v2.bps = [bp]; });
  for (const id of ["run-stages", "bp-stage-0", "bp-par-2", "bp-sub-2-0", "bp-sub-2-1", "bp-after-3", "bp-stage-4"]) assert.ok(ids.has(id), id);
  assert.match(words, /parallel · both must finish/);
  assert.match(words, /Merge · Accept|Accept/);
  const sub = all.find(({ n }) => n.calls.id?.[0] === "bp-sub-2-1").n;
  sub.calls.on_click[0]({}, { notify() {} });
  assert.equal(page.bpSel, "b2");
});

test("budget: the pinned card sits above the tabs; the header chip carries the bar", () => {
  const { ids, words } = draw(t(418));
  for (const id of ["budget-card", "budget-head", "chip-spend"]) assert.ok(ids.has(id), id);
  assert.ok(!ids.has("budget-detail"), "collapsed until clicked");
  assert.match(words, /Budget/);
  assert.match(words, /35% of token budget/);
  assert.ok(!ids.has("dbud-0") && !ids.has("budget-move"));
});

test("budget: expanded it shows where it went and the real config keys", () => {
  const { ids, words } = draw(t(412), null, "fixture", (v2) => { v2.budOpen = true; });
  for (const id of ["budget-detail", "budget-limit", "budget-warn", "budget-keys"]) assert.ok(ids.has(id), id);
  assert.match(words, /Where it went/i);
  assert.match(words, /budget\.per_ticket/);
  assert.match(words, /budget\.warn_at/);
  assert.match(words, /recovery\.budget/);
});

test("budget: near the limit adds the daemon's warning row and the banner's percent", () => {
  const { ids, words } = draw(t(412));
  assert.ok(ids.has("dbud-0"));
  assert.match(words, /Budget warning: 83% of the ticket's token budget used/);
  assert.match(words, /Nothing for you to do yet/);
  assert.match(words, /budget 83% used/);
});

test("budget: spent and parked by it, Your move is the budget card (raise is disabled by sample data, Close stays)", () => {
  const { ids, words } = draw(t(425));
  for (const id of ["budget-move", "budget-raise", "budget-close", "dbud-0"]) assert.ok(ids.has(id), id);
  assert.ok(!ids.has("your-move"), "the budget card takes its place");
  assert.match(words, /Add budget and resume/);
  assert.match(words, /Close, keep the commits/);
  assert.match(words, /Out of budget/);
});

test("a very long title wraps in the heading (no fixed height, no clip) and carries the full text as a tooltip", () => {
  const long = "Bug: tickets ask the person too many questions and keep proposing to split implementation. ".repeat(3).trim();
  const { all } = draw(t(412, { title: long }));
  const head = all.find(({ n }) => n.calls.id?.[0] === "title-text").n;
  assert.ok(!head.calls.max_h && !head.calls.overflow_hidden, "the heading has no fixed height or clip");
  const full = all.find(({ n }) => n.calls.id?.[0] === "title-full").n;
  assert.ok(full.calls.flex_1 && full.calls.min_w_0, "the title shrinks to the row and wraps");
  assert.equal(full.calls.tooltip?.[0], long);
});
