// The V2 Ticket page (docs/prototypes/ticket-v2), drawn when the V2_UI gate is on (v2UI in
// lib/model.js): one chat page. A slim header (title, blueprint and cost chips, the ask, Diff,
// Terminal, Dock, the run panel's toggle), the stage strip and whose turn it is, then the chat
// (factory-chat's view, copied into ./chat by sync.sh) with the run panel beside it: blueprint
// and plan, activity and checks, the brief and its questions, ticket memory (the digest, its
// edit and search), changes, ready rules and PRs, and sessions. The diff opens as the d window
// (lib/store.js showDiff). main.js keeps the files; this keeps the live parts (the diff, the
// ready rules), the answer box, and the memory search and editor.
import { div } from "gpui-kit";
import { h_flex, v_flex, h_resizable, resizable_panel, TextView, InputState, Input, TextareaState, Textarea, EditorState, Editor } from "gpui-base";
import { theme, exec, hc, run as herdrRun, notify, checking, shared, setShared, readTextFile } from "herdr";
import { parseStatusMd, repoBadge, prLinks, prColor, watchNote, crossRepoCards, sharedLinks, questionCards } from "./lib/model.js";
import { root, state, peekAgent, act, ask, showFile, readReviews, reloadStatus } from "./lib/store.js";
import { keyAction } from "./lib/keys.js";
import { cliCommand, answerResumeAsk, dropAsk, talkable } from "./lib/actions.js";
import { runControl, ticketKind, waitsOnYou, stageStrip, chips, askShort, askSource, slices, checks, checkCount, readyRules, readyCount,
  diffFiles, cut, activity, tail, terminalQuestion, answerKeys, buttons, pageKey,
  mdSections, digestView, hitRows, memoryKey, rebuildAsk, budgetBar, budgetBanner, budgetRows, whereItWent, raiseBudget } from "./lib/ticketv2.js";
import CLI from "./lib/cli.js"; // written by scripts/sync.sh

import { briefTab, activityTab, changesTab } from "./panel-ticket.js";
import { parseDiff } from "./lib/diff.js";
import { DOCK_TABS, DOCK_W, treeRows, dirsOf } from "./lib/dock.js";
import { sampleCli } from "./lib/samplecli.js";
import { turnBanner, yourMove, RUN_TABS, runTab, leadOn, leadSleep, leadStatus, leadSend, leadEvents, leadLine, daemonActions, blankStart, startPaths, briefCard, blueprintPicked, interviewStrip, triagePick, pickChips, NO_BLUEPRINT, chatPanel, sessionRows, newSession, ownChat, chatSessions, panelOpen, panelShown, VIEW_KEY, PANEL_KEY, PANEL_W, PANEL_HINT } from "./lib/ticketchat.js";
import { laneRows, laneStates } from "./lib/blueprints.js";
import { blueprintStages } from "./panel-blueprint.js";
import { memoryTab, sessionsTab } from "./panel-memory.js";
import { isReviewTicket, reviewKeyOf, reviewEntry, reviewState, reviewBanner, REVIEW_RUN_TABS, reviewTab } from "./lib/ticketreview.js";
import * as RV from "./review.js";
import * as BS from "./babysit.js";
import { bsView, bsChip, bsStripTag, bsBanner, bsEvents, bsRoundBudget, bsMove } from "./lib/ticketbs.js";
import { TicketChat } from "./chat/host.js"; // mods/factory-chat/chat/, copied by scripts/sync.sh

// A memory hit that belongs to a ticket tab (lib/ticketv2.js hitRows names the old numbers): the run panel tab that holds it now.
const HIT_TABS = { 1: "blueprint", 2: "activity", 3: "brief", 4: "changes", 5: "brief", 6: "memory" };
const TAIL_MS = 2000; // the live terminal's tail, while it shows
const SECTION_CHUNK = 20; // markdown sections drawn at first; "Show more" adds this many
const VIRTUAL_ROWS = 40; // the run panel draws this many plan or check rows; the rest are named in one line
const CLI_MS = 20000; // the diff and the ready rules, at most this often per ticket

// A quiet one-line note in the lead's column.
const autoLead = (id, t, text) => div().id(id).text_size(12).text_color(t.muted).child(text);

export class TicketV2 {
  constructor() {
    this.pick = null; // the option picked in the question card
    this.more = {}; // markdown key → sections drawn so far
    this.text = "";
    this.typing = false;
    this.lines = null; // the live terminal's last lines, or null before the first read
    this.diff = null; // { files, add, del, text } | { error }
    this.rules = null;
    this.live = null; // what the tail loop reads: { id, terminal } while a terminal shows
    this.loaded = {}; // ticket id → when the diff and rules were last read
    this.memory = null; // { id, key, digest } once `factory digest --json` answers, or { id, key, error }
    this.hits = null; // { id, query, rows } | { id, query, error } | { id, query, busy }
    this.query = "";
    this.editing = null; // the ticket whose digest is open in the editor
    this.busy = null; // "save" | "rebuild" while the CLI runs
    this.chat = new TicketChat(); // the Chat view; its retained view is made the first time it shows
    this.chatW = 0; // the Chat view's width, for folding the panel away on a narrow window
    this.dock = { open: false, tab: "files", scope: "changed", dirs: new Set(), file: null, text: null, tree: null, id: null }; // the right dock (lib/dock.js)
    this.bps = null; // blueprints.json's blueprints (the daemon writes it), for the ticket's stages and end step
    this.bpAt = 0; // when it was last read
    this.reviews = null; // reviews.json's doc (lib/reviews.js), for a peer-review ticket's page
    this.reviewsAt = 0;
    this.bsPick = null; // the option picked on a review comment that needs you (lib/ticketbs.js BS_OPTIONS)
    this.bsBusy = null; // "answer" | "correct" while `factory label` runs
    this.diffFile = null; // { id, path }: the dock's Diff tab shows this one file (a click in its tree)
  }

  // The run panel's open tab: page.runTab (set by a click or ⌘⌥1–6), else the first.
  tabOf(page) { return runTab(page.runTab).id; }

  // What the page's keys skip while you type: the answer box, the search box or the digest editor.
  focus(where, on) { this.typing = on ? where : this.typing === where ? false : this.typing; }

  // From the page's init: an InputState needs a live host call, so it can't wait for render.
  init() {
    this.input = InputState.new({ placeholder: "Or type your own answer…" });
    this.input.on("change", (_e, cx) => { this.text = this.input.value(); cx.notify(); });
    this.input.on("focus", () => this.focus("answer", true));
    this.input.on("blur", () => this.focus("answer", false));
    this.input.on("submit", (_e, cx) => this.send(cx));
    this.leadInput = TextareaState.new({ placeholder: "Message the ticket lead, or open a sub-step to talk to that agent…" });
    this.leadInput.set_auto_grow(1, 8);
    this.leadInput.on("focus", (_e, cx) => { this.focus("lead", true); cx.notify(); });
    this.leadInput.on("blur", (_e, cx) => { this.focus("lead", false); cx.notify(); });
    this.leadInput.on("submit", (e, cx) => { if (!e?.shift) this.sendLead(cx); });
    this.bsInput = InputState.new({ placeholder: "Or type your own answer…" });
    this.bsInput.on("focus", () => this.focus("bs", true));
    this.bsInput.on("blur", () => this.focus("bs", false));
    this.bsInput.on("submit", (_e, cx) => this.bsAnswer?.(cx));
    this.search = InputState.new({ placeholder: "Search this ticket's journal and transcripts…" });
    this.search.on("change", () => { this.query = this.search.value(); });
    this.search.on("focus", () => this.focus("search", true));
    this.search.on("blur", () => this.focus("search", false));
    this.search.on("submit", (_e, cx) => this.recall(cx));
    this.editor = EditorState.new({ language: "markdown", soft_wrap: true, line_numbers: false, folding: false });
    this.editor.on("focus", () => this.focus("editor", true));
    this.editor.on("blur", () => this.focus("editor", false));
  }

  // The factory CLI on the shown folder. `stdin`: text piped to it (sh's printf: exec has no stdin).
  cli(args, o = {}) {
    // Sample data: the read-only commands answer from the ticket's sample folder.
    if (state().status?.source === "fixture") return sampleCli(args, (rel) => readTextFile(`${root()}/${rel}`).catch(() => null), root());
    const c = cliCommand(CLI, root(), args);
    const run = o.stdin == null ? exec(c.command, c.args, { timeout: o.timeout ?? 30000 })
      : exec("sh", ["-c", 't=$1; shift; printf "%s" "$t" | "$@"', "factory-digest", o.stdin, c.command, ...c.args], { timeout: o.timeout ?? 30000 });
    return run.catch((e) => ({ code: 1, stdout: "", stderr: String(e) }));
  }
  // Resume (no confirm: it only starts the stage again). A refusal shows the CLI's own words; the status reloads either way.
  resume(ticket, cx) {
    if (this.busy) return;
    this.busy = "resume";
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await this.cli(["resume", String(ticket.id)], { timeout: 60000 });
      this.busy = null;
      if (r.code) notify({ title: `#${ticket.id} didn't resume`, body: TicketV2.why(r), level: "error" });
      reloadStatus(cx);
      cx.notify();
    });
  }
  static why(r) { return String(r.stderr || r.stdout || "").replace(/^factory: /, "").trim().split("\n")[0].slice(0, 300); }

  // The Memory tab's digest: `factory digest <id> --json`, again whenever the ticket's journal grows.
  loadMemory(ticket, cx) {
    const key = memoryKey(ticket);
    if (this.memoryKey === key) return;
    this.memoryKey = key;
    if (this.memory?.id !== ticket.id) { this.memory = null; this.hits = null; this.editing = null; }
    cx.spawn(async (cx) => {
      const r = await this.cli(["digest", String(ticket.id), "--json"]);
      if (this.memoryKey !== key) return;
      let digest;
      try { digest = r.code === 0 ? JSON.parse(r.stdout.trim().split("\n").at(-1)) : undefined; } catch {}
      this.memory = digest === undefined ? { id: ticket.id, key, error: `Couldn't read the digest: ${TicketV2.why(r) || "no answer"}` } : { id: ticket.id, key, digest };
      cx.notify();
    });
  }

  // The search box: `factory recall <id> "words" --json`, best match first. `drawing`: called from
  // render (a smoke run's seed), which is drawing already and mustn't ask for another frame.
  recall(cx, drawing = false) {
    const ticket = this.ticket;
    const query = (this.search?.value?.() ?? this.query).trim();
    if (!ticket || !query) return;
    if (state().status?.source !== "daemon") return notify({ title: "This is sample data", body: "Start a factory (factory init) to search a ticket's history.", level: "info", timeout: 3500 });
    this.hits = { id: ticket.id, query, busy: true };
    if (!drawing) cx.notify();
    cx.spawn(async (cx) => {
      const r = await this.cli(["recall", String(ticket.id), query, "--json", "--limit", "20"]);
      if (this.hits?.query !== query || this.hits?.id !== ticket.id) return;
      let rows = null;
      try { rows = r.code === 0 ? JSON.parse(r.stdout.trim().split("\n").at(-1)) : null; } catch {}
      this.hits = rows ? { id: ticket.id, query, rows } : { id: ticket.id, query, error: `Search failed: ${TicketV2.why(r) || "no answer"}` };
      cx.notify();
    });
  }

  // A hit's click: its transcript or file in the system's text editor (no line: Herdr's open takes
  // none, so the row names it), a PR or issue on GitHub, or the tab it belongs to.
  openHit(h, page, cx) {
    const to = h.target;
    if (!to) return;
    if (to.open === "tab") { page.runTab = HIT_TABS[to.tab] ?? "blueprint"; setShared(PANEL_KEY, true); cx.notify(); return; }
    cx.spawn(async () => {
      const r = await exec("open", to.open === "file" ? ["-t", to.path] : [to.url]).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code) notify({ title: `Couldn't open ${to.label}`, body: TicketV2.why(r), level: "error" });
      else if (to.line) notify({ title: `Opened the transcript`, body: `The hit is on line ${to.line}.`, level: "info", timeout: 3000 });
    });
  }

  edit(cx, drawing = false) {
    const d = this.memory?.digest;
    this.editing = this.ticket.id;
    this.editor.set_value(d?.text ?? "## Decisions and why\n- none\n## The person's answers\n- none\n## Tried and failed\n- none\n## Open questions\n- none\n## Current state\n- none\n");
    this.editor.focus?.();
    if (!drawing) cx.notify();
  }

  // Save: your text goes to `factory digest <id> --set -`, which stores it as yours, rewrites
  // TICKET-MEMORY.md and journals the edit.
  save(cx) {
    const ticket = this.ticket;
    const text = this.editor.value();
    if (this.busy || !text.trim()) return;
    this.busy = "save";
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await this.cli(["digest", String(ticket.id), "--set", "-", "--json"], { stdin: text });
      this.busy = null;
      if (r.code) notify({ title: "The digest wasn't saved", body: TicketV2.why(r), level: "error" });
      else { notify({ title: `#${ticket.id}'s digest saved`, body: "Later rewrites keep your corrections.", level: "success", timeout: 3000 }); this.editing = null; this.memoryKey = null; }
      cx.notify();
    });
  }

  // Rebuild: Haiku writes it again now. A digest you edited asks first.
  rebuild(cx) {
    const ticket = this.ticket;
    if (this.busy) return;
    const d = this.memory?.digest;
    if (d?.edited && d.from === ticket.id) return ask(rebuildAsk(ticket));
    this.busy = "rebuild";
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await this.cli(["digest", String(ticket.id), "--rebuild", "--json"], { timeout: 180000 });
      this.busy = null;
      if (r.code) notify({ title: "The digest wasn't rebuilt", body: TicketV2.why(r), level: "error" });
      else notify({ title: `#${ticket.id}'s digest rebuilt`, level: "success", timeout: 3000 });
      this.memoryKey = null;
      cx.notify();
    });
  }

  // The tail loop starts on the first V2 render, since the gate can turn on while the page is open.
  start(cx) {
    if (this.started || checking()) return;
    this.started = true;
    cx.spawn(async (cx) => {
      for (;;) {
        const live = this.live;
        if (live) {
          const r = await hc(["read", live.terminal]).catch(() => null);
          const lines = r?.code === 0 ? tail(r.stdout, 120) : null;
          if (this.live === live && JSON.stringify(lines) !== JSON.stringify(this.lines)) { this.lines = lines; cx.notify(); }
        }
        await new Promise((done) => cx.timer.after(TAIL_MS, done));
      }
    });
  }

  // blueprints.json beside status.json, at most every 5 s: the ticket's blueprint draws its lanes and names its end step.
  loadBlueprints(cx) {
    if (Date.now() - this.bpAt < 5000) return;
    this.bpAt = Date.now();
    cx.spawn(async (cx) => {
      let doc = null;
      try { doc = JSON.parse((await readTextFile(`${root()}/blueprints.json`)) ?? "null"); } catch {}
      const list = Array.isArray(doc?.blueprints) ? doc.blueprints.filter((b) => !b.error && Array.isArray(b.stages)) : null;
      if (JSON.stringify(list) !== JSON.stringify(this.bps)) { this.bps = list; cx.notify(); }
    });
  }

  // reviews.json beside status.json, at most every 5 s, only while a review ticket shows: its PR's risk, budget, findings.
  loadReviews(cx) {
    if (Date.now() - this.reviewsAt < 5000) return;
    this.reviewsAt = Date.now();
    cx.spawn(async (cx) => {
      const r = await readReviews().catch(() => null);
      const doc = r?.doc ?? null;
      if (JSON.stringify(doc) !== JSON.stringify(this.reviews)) { this.reviews = doc; cx.notify(); }
    });
  }

  // The diff (files changed) and, on a ready ticket, the ready rules: the CLI on the shown folder.
  loadCli(ticket, kind, cx) {
    const key = `${ticket.id}:${ticket.state}`;
    const last = this.loaded[key];
    if (last && Date.now() - last < CLI_MS) return;
    this.loaded = { [key]: Date.now() };
    if (this.diffFor !== ticket.id) { this.diff = null; this.rules = null; this.diffFor = ticket.id; }
    cx.spawn(async (cx) => {
      const run = (args) => this.cli(args);
      if (!["grooming", "queued"].includes(ticket.state)) {
        const r = await run(["diff", String(ticket.id)]);
        const parse = (r) => (r.code === 0 ? { ...diffFiles(r.stdout), raw: r.stdout } : { error: `No diff: ${cut((r.stderr || r.stdout || "").replace(/^factory: /, "").trim().split("\n")[0], 90)}` });
        this.diff = parse(r);
      }
      if (kind === "ready") {
        const r = await run(["ready", String(ticket.id)]);
        this.rules = r.code === 0 ? readyRules(r.stdout) : null;
      }
      if (this.diffFor === ticket.id) cx.notify();
    });
  }

  // The dock's All files tree and a file's text: `factory files <id>` and `factory file <id> <path>`.
  loadTree(ticket, cx) {
    const k = this.dock;
    if (k.id !== ticket.id) Object.assign(k, { id: ticket.id, file: null, text: null, tree: null, dirs: new Set() });
    if (k.tree) return;
    k.tree = { busy: true };
    cx.spawn(async (cx) => {
      const r = await this.cli(["files", String(ticket.id), "--json"]);
      let j = null;
      try { j = r.code === 0 ? JSON.parse(r.stdout.trim().split("\n").at(-1)) : null; } catch {}
      if (k.id === ticket.id) k.tree = j ? { paths: j.paths, cut: j.cut } : { error: TicketV2.why(r) || "no answer" };
      cx.notify();
    });
  }
  loadFile(ticket, path, cx) {
    const k = this.dock;
    k.file = path; k.text = { busy: true };
    cx.spawn(async (cx) => {
      const r = await this.cli(["file", String(ticket.id), path, "--json"]);
      let j = null;
      try { j = r.code === 0 ? JSON.parse(r.stdout.trim().split("\n").at(-1)) : null; } catch {}
      if (k.file === path) k.text = j ? { text: j.text, note: j.note } : { note: TicketV2.why(r) || "no answer" };
      cx.notify();
    });
  }

  // The right dock: Files (the changed or all-files tree, a file's text under it) and Diff (the
  // changed files, one file's diff under them). A click on a tree file picks it for the tab.
  dockView(ticket, daemon, d, t, mono, cx) {
    const k = this.dock;
    const started = !["grooming", "queued"].includes(ticket.state);
    const all = k.scope === "all";
    if (k.id !== ticket.id) Object.assign(k, { id: ticket.id, file: null, text: null, tree: null, dirs: new Set() });
    if (daemon && started && all && !checking()) this.loadTree(ticket, cx);
    const changed = d?.raw != null ? parseDiff(d.raw, 3000).files : [];
    const stat = new Map(changed.map((f) => [f.path, f]));
    const paths = all && k.tree?.paths ? k.tree.paths : changed.map((f) => f.path);
    const diffTab = k.tab === "diff";
    const dirs = all ? k.dirs : new Set([...dirsOf(paths), ...k.dirs]);
    const pill = (id, label, on, fn) => div().id(id).px(8).py(2).rounded(5).text_size(12).cursor_pointer().bg(on ? t.raised : t.surface)
      .text_color(on ? t.foreground : t.muted).hover((st) => st.text_color(t.foreground)).on_click((_e, c) => { fn(); c.notify(); }).child(label);
    const tree = v_flex().id("dock-tree").flex_none().max_h(220).overflow_y_scroll().py(4)
      .children(treeRows(paths, dirs).map((r, i) => {
        const f = stat.get(r.path);
        const on = r.kind === "file" && (diffTab ? this.diffFile?.path === r.path : k.file === r.path);
        return h_flex().id(`dock-r-${i}`).gap(6).px(8).py(2).items_center().cursor_pointer().bg(on ? t.raised : t.surface).hover((st) => st.bg(t.hover))
          .child(div().flex_none().w(r.depth * 12))
          .child(div().w(12).flex_none().text_color(t.dim).child(r.kind === "dir" ? (r.open ? "▾" : "▸") : ""))
          .child(div().flex_1().min_w_0().truncate().text_color(r.kind === "dir" ? t.muted : t.foreground).child(r.name))
          .when(Boolean(f), (el) => el.child(div().flex_none().text_size(11.5).text_color(t.done).child(`+${f.add}`)).child(div().flex_none().text_size(11.5).text_color(t.ansi1).child(`−${f.del}`)))
          .on_click((_e, c) => {
            if (r.kind === "dir") { const n = new Set(k.dirs); if (n.has(r.path)) n.delete(r.path); else n.add(r.path); k.dirs = n; }
            else if (diffTab) this.diffFile = { id: ticket.id, path: r.path };
            else this.loadFile(ticket, r.path, c);
            c.notify();
          });
      }));
    const note = !started ? `#${ticket.id} hasn't started; no worktree yet.` : !daemon ? "Sample data: a real ticket's files show here."
      : all ? (!k.tree || k.tree.busy ? "Reading the files…" : k.tree.error ? k.tree.error : null)
      : !d ? "Reading the diff…" : d.error ? d.error : !changed.length ? "No changes yet." : null;
    const fileEl = !k.file ? div().px(12).py(10).text_color(t.dim).child("Pick a file.")
      : !k.text || k.text.busy ? div().px(12).py(10).text_color(t.dim).child("Reading the file…")
      : k.text.text == null ? div().px(12).py(10).text_color(t.dim).child(k.text.note)
      : v_flex().id("dock-file").flex_1().min_h(0).overflow_y_scroll().font_family(mono).text_size(12).px(12).py(6)
        .children(k.text.text.split("\n").slice(0, 2000).map((l, i) => div().id(`df-${i}`).whitespace_nowrap().text_color(t.foreground).child(l || " ")));
    return v_flex().id("dock").size_full().bg(t.surface).border_l(1).border_color(t.border)
      .child(h_flex().id("dock-tabs").flex_none().gap(2).px(8).border_b(1).border_color(t.border)
        .children(DOCK_TABS.map((x) => h_flex().id(`dock-tab-${x.id}`).px(10).py(6).cursor_pointer().border_b(2).border_color(x.id === k.tab ? t.accent : t.surface)
          .text_color(x.id === k.tab ? t.foreground : t.muted).hover((st) => st.text_color(t.foreground)).on_click((_e, c) => { k.tab = x.id; c.notify(); }).child(x.title))))
      .child(h_flex().id("dock-scope").flex_none().gap(4).px(8).py(6).border_b(1).border_color(t.border)
        .child(pill("dock-changed", "Changed", !all, () => { k.scope = "changed"; }))
        .child(pill("dock-all", "All files", all, () => { k.scope = "all"; })))
      .child(note ? div().px(12).py(10).text_color(t.dim).child(note) : tree)
      .child(diffTab ? this.diffView(ticket, daemon || state().status?.source === "fixture", d, t, mono, this.diffFile?.id === ticket.id ? this.diffFile.path : null) : fileEl);
  }

  // The lead's chat: what you typed goes to the lead as a note (lib/ticketchat.js leadSend), never into an agent's terminal.
  sendLead(cx) {
    const args = leadSend(this.ticket, state().status, this.leadInput.value());
    if (!args) return;
    if (state().status?.source !== "daemon") return notify({ title: "This is sample data", body: "Start a factory (factory init) to message the lead.", level: "info", timeout: 3500 });
    this.leadInput.set_value("");
    cx.spawn(async () => {
      const r = await this.cli(args);
      if (r.code !== 0) notify({ title: "Couldn't message the lead", body: String(r.stderr || r.stdout || "").trim().slice(0, 300), level: "error" });
      cx.notify();
    });
  }

  // The lead's Chat view: LEAD.md and the lead's events in a centered 780px column, with your move, the daemon's rows and the
  // start paths in the flow of the conversation, and the pushbar and the composer pinned under it (the prototype's .log, .pushbar, .comp).
  leadChat(page, ticket, t, now, { flow, bar, mono }) {
    const evs = activity(leadEvents(ticket).map((e) => e), now, 50).reverse();
    const cards = flow();
    const asleep = leadSleep(state().status, ticket)?.asleep;
    const lead = leadSleep(state().status, ticket);
    const empty = !page.files["LEAD.md"] && evs.length === 0 && cards.length === 0;
    const focused = this.typing === "lead";
    const composer = v_flex().id("lead-box").flex_none().w_full().px(20).pt(10).pb(14).items_center()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(v_flex().id("lead-composer").w_full().max_w(780).px(12).py(9).gap(6).rounded(12).border(1).border_color(focused ? t.accent : t.border).bg(t.background)
        .child(Textarea.new(this.leadInput).w_full().min_h(42).border_0().bg(t.background).text_size(13.5).text_color(t.foreground))
        .child(h_flex().gap(8).items_center().text_size(12).text_color(t.muted)
          .child(div().id("lead-target").flex_none().px(9).py(1).rounded_full().border(1).border_color(t.border).tooltip("Talks only to the ticket lead").child("To: Ticket lead ▾"))
          .child(div().flex_1().min_w_0().truncate().child(asleep ? "asleep · wakes when you send" : ""))
          .child(div().flex_none().text_color(t.dim).child("Enter to send"))
          .child(div().id("lead-send").flex_none().px(12).py(5).rounded(6).border(1).border_color(t.accent).bg(t.accent).text_color(t.background).font_semibold().cursor_pointer()
            .hover((st) => st.opacity(0.9)).on_click((_e, cx) => this.sendLead(cx)).child("Send"))));
    return v_flex().id("lead-chat").size_full().min_w_0().min_h(0)
      .child(v_flex().id("lead-scroll").flex_1().min_h(0).overflow_y_scroll().items_center()
        .child(v_flex().w_full().max_w(780).px(20).py(18).gap(14)
          .when(Boolean(lead?.asleep), (el) => el.child(autoLead("lead-asleep", t, lead.text)))
          .when(empty, (el) => el.child(v_flex().id("lead-empty").pt(28).gap(8)
            .child(div().text_size(22).font_semibold().text_color(t.foreground).child("Talk to the ticket lead"))
            .child(div().text_color(t.muted).max_w(520).child("Write below and the lead reads it at its next run. It answers here, and tells you when it needs a decision. Agents on the ticket stay out of this chat."))))
          .when(Boolean(page.files["LEAD.md"]), (el) => el.child(TextView.markdown(`md-lead-${ticket.id}-${page.files["LEAD.md"].length}`, page.files["LEAD.md"])))
          .children(evs.map((e, i) => h_flex().id(`le-${i}`).gap(10).text_size(12).child(div().w(48).flex_none().text_color(t.dim).child(e.time)).child(div().flex_1().min_w_0().text_color(t.foreground).child(e.text))))
          .children(cards)))
      .child(bar() ?? div())
      .child(composer);
  }

  // Send: in the asks state the answer is typed into the live terminal (the option's number, or
  // your words), which then opens as "Answer in terminal" does. Parked, it goes to the answer
  // dialog (factory answer), prefilled, to confirm before the stage restarts.
  send(cx) {
    const ticket = this.ticket;
    if (!ticket) return;
    const kind = ticketKind(ticket);
    if (kind === "parked") return ask(answerResumeAsk(ticket, this.text));
    if (kind !== "asks") return;
    if (state().status?.source !== "daemon") return notify({ title: "This is sample data", body: "Start a factory (factory init) to answer an agent.", level: "info", timeout: 3500 });
    const steps = answerKeys(ticket.terminal, terminalQuestion(this.lines ?? []), this.pick, this.text);
    if (!steps.length) return notify({ title: "Pick an option or type an answer", level: "info", timeout: 2500 });
    cx.spawn(async (cx) => {
      for (const args of steps) {
        const r = await hc(args).catch((e) => ({ code: 1, stderr: String(e) }));
        if (r.code !== 0) { notify({ title: `Couldn't type into ${ticket.terminal}`, body: String(r.stderr || r.stdout || "").trim().slice(0, 300), level: "error" }); break; }
      }
      this.pick = null;
      this.text = "";
      this.input?.set_value?.("");
      peekAgent(ticket);
      cx.notify();
    });
  }

  // A click or key on this page: the shared actions, plus the two only this page has.
  act(a, ticket, s) {
    if (a.kind === "drop") return ask(dropAsk(ticket));
    if (a.kind === "github") {
      const url = prLinks(ticket, s.factory.repo).find((l) => l.url)?.url;
      return url ? exec("open", [url]) : notify({ title: `#${ticket.id} has no PR yet`, level: "info", timeout: 2500 });
    }
    return act(a, ticket);
  }

  render(page, ticket, s, cx) {
    const t = theme();
    const now = Date.now();
    this.start(cx);
    this.ticket = ticket;
    const kind = ticketKind(ticket);
    const bud = budgetBar(ticket); // the per-ticket budget bar's numbers (lib/ticketv2.js), null before it has any
    const daemon = s.source === "daemon";
    const read = daemon || s.source === "fixture"; // the CLI answers: the factory's, or the sample folder's
    const showTail = daemon && ticket.terminal && (kind === "working" || kind === "asks");
    const live = showTail ? { id: ticket.id, terminal: ticket.terminal } : null;
    if (live?.terminal !== this.live?.terminal) { this.live = live; this.lines = null; this.pick = null; }
    if (read && !checking()) { this.loadCli(ticket, kind, cx); this.loadBlueprints(cx); }
    const bp = this.bps?.find((b) => b.name === ticket.blueprint) ?? null;
    const lanes = bp ? laneStates(laneRows(bp), ticket.stage ?? null) : [];
    // A peer review (a teammate's PR): its own header, banner, chat cards and run panel (review.js). The PR's risk, budget and findings are reviews.json's.
    if (reviewKeyOf(ticket) && !checking()) this.loadReviews(cx);
    const rt = isReviewTicket(ticket, this.reviews);
    const rpr = rt ? reviewEntry(ticket, this.reviews) : null;
    const rstate = rt ? reviewState(ticket) : null;
    page.review = rt;
    // A watched PR and its review rounds (babysit.js): its own banner, chip, strip tag, chat rows, escalation card and PR tab.
    const bsv = !rt ? bsView(ticket, now) : null;
    const grouped = lanes.some((r) => r.branches);

    const files = page.files;
    const { stages } = parseStatusMd(files["STATUS.md"]);
    const tone = (k) => ({ ok: t.done, bad: t.ansi1, warn: t.blocked, ask: t.blocked, accent: t.accent, working: t.working, dim: t.dim, rule: t.foreground })[k] ?? t.muted;
    const askC = t.blocked;
    const label = (text, right) => h_flex().gap(8).items_center().text_size(11).text_color(t.dim)
      .child(div().flex_1().child(text.toUpperCase())).when(Boolean(right), (el) => el.child(div().text_size(11.5).text_color(t.muted).child(right)));
    const empty = (text) => div().px(10).py(8).text_color(t.dim).child(text);
    const md = (name) => (files[name] ? TextView.markdown(`md-v2-${ticket.id}-${name}`, files[name]) : null);
    // Markdown with its headings drawn as the page's small section labels, not as document titles.
    // A long document draws its first SECTION_CHUNK sections; "Show more" draws the next.
    const sections = (key, text) => {
      const all = mdSections(text);
      const shown = all.slice(0, this.more[key] ?? SECTION_CHUNK);
      const rest = all.length - shown.length;
      return [...shown.map((sec, i) => sectionEl(key, sec, i)),
        ...(rest > 0 ? [pill(`${key}-more`, `Show ${Math.min(rest, SECTION_CHUNK)} more of ${rest}`, (cx) => { this.more[key] = shown.length + SECTION_CHUNK; cx.notify(); })] : [])];
    };
    const sectionEl = (key, sec, i) => (v_flex().id(`${key}-${i}`).gap(2).pt(i ? 6 : 0)
      .when(Boolean(sec.heading), (el) => el.child(div().text_size(12).font_semibold().text_color(t.muted).child(sec.heading)))
      .child(TextView.markdown(`${key}-${ticket.id}-${i}`, sec.body)));
    const pill = (id, text, onClick, tone) => h_flex().id(id).flex_none().px(9).py(4).rounded(6).border(1).text_size(12).cursor_pointer()
      .border_color(tone === "primary" ? t.accent : tone === "warn" ? t.blocked : t.border).text_color(tone === "primary" ? t.accent : tone === "warn" ? t.blocked : t.foreground)
      .bg(t.background).hover((st) => st.border_color(t.accent)).on_click((_e, cx) => onClick(cx)).child(text);

    // ── left ──────────────────────────────────────────────────────────────
    // The budget bar (ticket redesign 25): ok = accent, at the warn share = working, spent = blocked.
    const budC = (b) => (b.level === "out" ? t.blocked : b.level === "warn" ? t.working : t.accent);
    const budTrack = (b, w, h, tick) => div().relative().w(w).h(h).flex_none().rounded(3).bg(t.border)
      .child(div().h(h).w(`${(b.fill * 100).toFixed(1)}%`).rounded(3).bg(h === 4 && b.level === "ok" ? t.muted : budC(b)))
      .when(tick, (el) => el.child(div().absolute().top(-2).left(`${b.tick * 100}%`).w(1).h(h + 4).bg(t.dim)));
    const chipEl = (c) => c.id === "spend" && bud ? h_flex().id("chip-spend").gap(6).px(8).py(2).rounded(5).border(1).text_size(11.5).items_center().cursor_pointer()
      .border_color(bud.level === "ok" ? t.border : budC(bud)).text_color(bud.level === "ok" ? t.muted : budC(bud))
      .hover((st) => st.border_color(t.accent)).tooltip("Budget: open the run panel with its details")
      .on_click((_e, cx) => { this.budOpen = true; setShared(PANEL_KEY, true); cx.notify(); })
      .child(div().text_color(bud.level === "ok" ? t.foreground : budC(bud)).child(c.value)).child(budTrack(bud, 46, 4, false))
      : h_flex().id(`chip-${c.id}`).gap(4).px(8).py(2).rounded(5).border(1).text_size(11.5)
      .border_color(c.tone === "warn" ? t.blocked : c.tone === "bad" ? t.ansi1 : c.tone === "ok" ? t.done : t.border).text_color(c.tone === "warn" ? t.blocked : c.tone === "bad" ? t.ansi1 : c.tone === "ok" ? t.done : t.muted)
      .when(Boolean(c.url), (el) => el.cursor_pointer().hover((st) => st.bg(t.hover)).on_click(() => exec("open", [c.url])))
      .when(Boolean(c.tip), (el) => el.tooltip(c.tip))
      .when(Boolean(c.label), (el) => el.child(div().child(c.label)))
      .child(div().text_color(c.tone === "warn" ? t.blocked : c.tone === "bad" ? t.ansi1 : c.tone === "ok" ? t.done : t.foreground).child(c.value));
    const base = stageStrip(stages, ticket, kind);
    // A blueprint with a parallel group draws its own stages (a bracket, a line per branch); else STATUS.md's.
    const nowOf = base.find((x) => x.state === "now");
    const picked = blueprintPicked(ticket); // no blueprint yet: no pipeline, only the interview
    const strip = !picked ? interviewStrip() : grouped ? lanes.map((r) => ({ name: r.name, state: r.state, branches: r.branches,
      sub: r.state === "now" ? (nowOf?.sub ?? "") : r.state === "done" ? (base.find((x) => x.name.toLowerCase() === r.name)?.sub ?? "") : "",
      pulse: r.state === "now" && Boolean(nowOf?.pulse), asks: r.state === "now" && Boolean(nowOf?.asks) })) : base;
    // The phase strip: chips with arrows (docs/prototypes/ticket-v3 .strip). Built per use: an element has one parent.
    const parkedNow = kind === "parked";
    const stripEl = () => strip.length > 0 && h_flex().id("strip").gap(4).flex_wrap().items_center().text_size(12)
      .children(strip.flatMap((st, i) => {
        const now = st.state === "now";
        const c = now ? (parkedNow ? t.blocked : st.asks ? askC : t.accent) : st.state === "done" ? t.muted : t.dim;
        const tint = now && !parkedNow ? (st.asks ? `${askC}17` : `${t.accent}1f`) : null;
        const pill = h_flex().id(`st-${i}`).flex_none().gap(5).px(9).py(2).rounded(999).border(1).items_center().text_color(c)
          .border_color(now ? c : t.background).when(Boolean(tint), (el) => el.bg(tint))
          .when(st.state === "done", (el) => el.child(div().flex_none().text_size(12).text_color(t.done).child("✓")))
          .when(st.pulse && !parkedNow, (el) => el.child(div().size(7).flex_none().rounded_full().bg(c).loop("opacity", { from: 1, to: 0.3, period: 1400 })))
          .when(parkedNow && now, (el) => el.child(div().flex_none().text_color(c).child("⏸")))
          .child(div().child(st.name));
        const par = st.branches?.length ? [div().id(`st-${i}-par`).flex_none().text_size(11).text_color(t.accent)
          .child(st.branches.map((b) => (b.name.match(/^S\d+/)?.[0] ?? b.name)).join(" ∥ "))] : [];
        const note = strip.length === 1 && st.sub ? [div().id(`st-${i}-note`).flex_none().text_size(11.5).text_color(t.dim).child(st.sub)] : [];
        return [...(i > 0 ? [div().id(`st-${i}-ar`).flex_none().text_color(t.border).child("›")] : []), pill, ...par, ...note];
      }).concat(bsv && bsStripTag(bsv) ? [div().id("st-bs-ar").flex_none().text_color(t.border).child("›"), div().id("st-bs-tag").flex_none().text_size(11).text_color(t.accent).child(bsStripTag(bsv))] : []));

    const sl = slices(files["SLICES.md"], ticket, kind);
    const ck = checks(files["EVIDENCE.md"]);
    const waiting = questionCards(ticket);
    const prs = prLinks(ticket, s.factory.repo);
    const RESULT = { pass: ["✓", t.done], fail: ["✗", t.ansi1], broken: ["⚠", t.blocked], pending: ["○", t.dim] };
    const extra = {
      pr: () => {
        const cards = crossRepoCards(ticket);
        const watch = watchNote(ticket, now);
        return [
          ...(prs.length ? prs.map((l) => h_flex().id(`pr-${l.slug}`).gap(10).px(10).py(7).rounded(7).items_center()
            .when(Boolean(l.url), (el) => el.cursor_pointer().hover((st) => st.bg(t.hover)).on_click(() => exec("open", [l.url])))
            .child(div().w(14).flex_none().text_color(prColor(t, l.state)).child(l.state === "merged" ? "✓" : "↗"))
            .child(div().flex_1().min_w_0().truncate().text_color(t.foreground).child(`${l.text} ${ticket.title}`))
            .child(div().text_size(12).text_color(prColor(t, l.state)).child(l.word))
            .when(Boolean(l.url), (el) => el.child(div().text_size(12).text_color(t.accent).child("open ↗"))))
            : [empty(ticket.state === "merged" || ticket.state === "closed" ? "No PR." : "No PR yet. It opens once the ready rules pass.")]),
          ...(watch ? [div().px(10).text_size(12).text_color(t.muted).child(watch)] : []),
          ...(cards ? [div().px(10).text_size(12).text_color(t.muted).child(cards.map((c) => `${c.slug} (${c.role}): ${c.pr} · ${c.order}`).join("   "))] : []),
          ...(files["PR.md"] ? [div().px(10).pt(4).child(md("PR.md"))] : []),
        ];
      },
      ask: () => {
        const src = askSource(ticket, s.factory.repo, files);
        return [
          v_flex().px(4).gap(6)
            .child(h_flex().gap(6).items_center().text_size(12).text_color(t.dim).child(`Source: ${src.line}`)
              .when(Boolean(src.url), (el) => el.child(div().id("ask-source").text_color(t.accent).cursor_pointer().on_click(() => exec("open", [src.url])).child("open ↗")))),
          ...(files["GROOMING.md"] ? [div().pt(4).px(4).child(label("What triage made of it")), div().px(4).child(md("GROOMING.md"))] : []),
          ...(files["INTENT.md"] ? [div().pt(4).px(4).child(label("The spec (INTENT.md)")), div().px(4).child(md("INTENT.md"))] : []),
          ...(!files["GROOMING.md"] && !files["INTENT.md"] ? [empty("Nothing beyond the title yet: triage writes GROOMING.md, the spec stage INTENT.md.")] : []),
        ];
      },
      memory: () => {
        if (!daemon) return [empty("Sample data: a real ticket's digest shows here, with its search, Edit and Rebuild.")];
        const m = this.memory?.id === ticket.id ? this.memory : null;
        const v = m && !m.error ? digestView(m.digest, ticket.id, now) : null;
        const editing = this.editing === ticket.id;
        const h = this.hits?.id === ticket.id ? this.hits : null;
        const rows = h?.rows ? hitRows(h.rows, s.factory.repo, now) : [];
        const searchEl = h_flex().id("memory-search").gap(8).px(4).items_center()
          .child(div().id("search-box").flex_1().min_w_0().on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .child(Input.new(this.search).w_full().h(30).px(9).rounded(6).border(1).border_color(t.border).bg(t.background).text_size(12.5).text_color(t.foreground)))
          .child(pill("search-go", "Search", (cx) => this.recall(cx)))
          .when(Boolean(h), (el) => el.child(pill("search-clear", "Clear", (cx) => { this.hits = null; this.search.set_value?.(""); this.query = ""; cx.notify(); })));
        const hitEl = (r) => h_flex().id(r.id).gap(8).px(6).py(5).rounded(6).items_start().text_size(12)
          .when(Boolean(r.target), (el) => el.cursor_pointer().hover((st) => st.bg(t.hover)).on_click((_e, cx) => this.openHit(r, page, cx)))
          .child(div().w(14).flex_none().text_color(r.source === "transcript" ? t.accent : t.dim).child(r.mark))
          .child(div().w(70).flex_none().truncate().text_color(t.muted).child(r.who))
          .child(v_flex().flex_1().min_w_0().gap(1).child(div().text_color(t.foreground).child(r.snippet))
            .when(Boolean(r.where), (el) => el.child(div().text_size(11.5).text_color(r.target ? t.accent : t.dim).child(r.where))))
          .child(div().w(44).flex_none().text_right().text_color(t.dim).child(r.time));
        const hitsEl = !h ? [] : h.busy ? [empty(`Searching for "${h.query}"…`)] : h.error ? [empty(h.error)]
          : !rows.length ? [empty(`Nothing in #${ticket.id}'s journal or transcripts matches "${h.query}".`)]
          : [div().px(4).pt(2).child(label(`${rows.length} match${rows.length > 1 ? "es" : ""} for "${h.query}"`)), v_flex().id("hits").gap(1).children(rows.map(hitEl))];
        const editorEl = editing ? v_flex().id("digest-editor").h(340).rounded(6).border(1).border_color(t.accent).bg(t.background).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Editor.new(this.editor).size_full()) : null;
        const noteEls = (v?.notes ?? []).map((n, i) => div().id(`digest-note-${i}`).text_size(12).text_color(i === 0 && v.state === "inherited" ? t.blocked : t.muted).child(n));
        return memoryTab({ t, mono: t.typography?.mono ?? "Menlo", ticket, status: state().status, rows: this.chat.rows ?? [], m, v, editing, busy: this.busy, hitsEl, searchEl, editorEl, noteEls,
          onOpen: (cx) => { showFile(ticket, "digest.md"); cx.notify(); }, onEdit: (cx) => this.edit(cx), onSave: (cx) => this.save(cx),
          onCancel: (cx) => { this.editing = null; cx.notify(); }, onRebuild: (cx) => this.rebuild(cx) });
      },
    };
    const links = sharedLinks(ticket);
    const short = askShort(files);
    const mono = cx.theme?.()?.typography?.mono ?? "Menlo";
    const rules = kind === "ready" && v_flex().id("ready-rules").gap(4)
      .child(label("Ready rules", this.rules?.length ? `${this.rules.filter((r) => r.result === "pass").length} of ${this.rules.length}` : null))
      .children(this.rules?.length ? this.rules.map((r, i) => h_flex().id(`rule-${i}`).gap(8).items_start()
        .child(div().w(14).flex_none().text_color(RESULT[r.result === "skipped" ? "pending" : r.result][1]).child(RESULT[r.result === "skipped" ? "pending" : r.result][0]))
        .child(div().flex_1().min_w_0().text_color(t.foreground).child(r.rule)).child(div().text_size(12).text_color(t.dim).child(r.detail)))
        : [div().text_size(12).text_color(t.muted).child(readyCount(ticket) ? `${readyCount(ticket)} pass.` : "The pr stage checks them.")]);

    const d = this.diffFor === ticket.id ? this.diff : null;
    const btns = buttons(ticket, kind);
    const button = (b) => h_flex().id(`btn-${b.id}`).gap(6).px(11).py(6).rounded(6).border(1).items_center().cursor_pointer().text_size(12.5)
      .border_color(b.tone === "primary" ? t.accent : b.tone === "ask" ? askC : t.border).bg(t.background)
      .text_color(b.tone === "primary" ? t.accent : b.tone === "ask" ? askC : t.foreground)
      .hover((st) => st.border_color(t.accent)).on_click(() => this.act(b.action, ticket, s))
      .child(b.label).child(div().text_size(11).text_color(t.dim).child(b.key));
    const refresh = h_flex().id("btn-refresh").px(11).py(6).rounded(6).border(1).border_color(t.border).bg(t.background).cursor_pointer().text_size(12.5)
      .text_color(t.muted).hover((st) => st.border_color(t.accent)).on_click(() => page.refresh(ticket, cx)).child(page.refreshing ? "Refreshing…" : "Refresh");

    // ── The page: one chat, its run panel beside it ──────────────────────
    // The sidebar reads which view shows, to open its threads on the chat while it does; there is one
    // view now, so it is always "chat". Written from a task after the frame: Herdr drops a setShared made while drawing.
    if (!checking() && shared(VIEW_KEY) !== "chat" && this.publishing !== "chat") {
      this.publishing = "chat";
      cx.spawn(async (cx) => {
        await new Promise((done) => cx.timer.after(0, done));
        this.publishing = null;
        if (shared(VIEW_KEY) !== "chat") setShared(VIEW_KEY, "chat");
      });
    }
    const lead = leadOn(s);
    const leadInfo = leadStatus(s) ? { ls: leadStatus(s), l: lead ? leadLine(ticket) : null } : null;
    const move = yourMove(ticket, { question: kind === "asks" ? terminalQuestion(this.lines ?? []) : null, waiting, blueprint: bp });
    // The prototype's Your move card (.move): a small uppercase tag and a bold title, the reason, option rows with a key hint,
    // the answer box, the buttons, and a quiet line of what happens next. Built per use: an element can't have two parents.
    const kbd = (n) => div().w(20).h(18).flex_none().flex().items_center().justify_center().rounded(3).border(1).border_color(t.border).text_size(11).font_family(mono).text_color(t.dim).child(String(n));
    const moveEl = () => move && v_flex().id("your-move").w_full().flex_none().p(14).px(16).gap(10).rounded(11).border(1).border_color(askC).bg(t.surface)
      .child(h_flex().gap(10).items_center()
        .child(div().flex_none().px(6).rounded(5).border(1).border_color(askC).text_size(11).text_color(askC).font_semibold().child("YOUR MOVE"))
        .child(div().flex_1().min_w_0().font_semibold().text_size(14).text_color(t.foreground).child(move.title)))
      .child(div().text_color(t.muted).child(move.reason))
      .children(move.options.map((o) => h_flex().id(`mv-opt-${o.n}`).gap(8).px(9).py(7).rounded(6).border(1).items_start().cursor_pointer()
        .border_color(this.pick === o.n ? askC : t.border).when(this.pick === o.n, (el) => el.bg(`${askC}22`))
        .hover((st) => st.border_color(askC)).on_click((_e, cx) => { this.pick = this.pick === o.n ? null : o.n; cx.notify(); })
        .child(kbd(o.n))
        .child(v_flex().flex_1().min_w_0().child(div().text_color(t.foreground).child(o.label))
          .when(Boolean(o.detail), (el) => el.child(div().text_size(12).text_color(t.muted).child(o.detail))))))
      .when(Boolean(move.input), (el) => el
        .child(h_flex().gap(8).items_center()
          .child(this.input ? div().id("move-answer-box").flex_1().min_w_0().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(this.input).w_full().h(32).px(9).rounded(6).border(1).border_color(t.border).bg(t.background).text_size(12.5).text_color(t.foreground)) : div().flex_1())
          .child(div().id("move-send").px(12).py(6).rounded(6).border(1).border_color(askC).text_color(askC).text_size(12.5).cursor_pointer()
            .hover((st) => st.opacity(0.85)).on_click((_e, cx) => this.send(cx)).child(move.input.submit)))
        .child(div().text_size(12).text_color(t.dim).child(move.input.hint)))
      .child(h_flex().id("move-actions").gap(8).flex_wrap().children(move.buttons.map((b) => button(b))));
    const acts = daemonActions(ticket.events, now, 3);
    // The prototype's .auto row: a dashed border, the actor as a small uppercase tag, what it did in bold, then what you owe it.
    const actorC = { daemon: t.working, triage: t.accent, learner: t.done, lead: t.muted, you: askC, agent: t.muted, babysitter: t.done, "pre-judge": t.accent };
    const autoRow = (id, who, bold, rest, time) => h_flex().id(id).w_full().gap(10).px(10).py(6).rounded(8).border(1).border_dashed().border_color(t.border).items_center().text_size(12.5)
      .child(div().flex_none().px(5).rounded(4).border(1).border_color(t.border).text_size(10.5).text_color(actorC[who] ?? t.muted).child(String(who).toUpperCase()))
      .child(div().flex_1().min_w_0().text_color(t.muted).child(div().font_semibold().text_color(t.foreground).child(bold)).when(Boolean(rest), (el) => el.child(rest)))
      .when(Boolean(time), (el) => el.child(div().flex_none().font_family(mono).text_size(11).text_color(t.dim).child(time)));
    const actEls = () => acts.slice().reverse().map((a, i) => {
      const tail = a.who === "you" ? "" : a.line.slice(`${a.who} ${a.text}`.length).replace(/^ · /, "");
      return autoRow(`dact-${i}`, a.who, a.text, tail, a.time);
    });
    // A ticket nobody pushed: three paths, each an existing command (lib/ticketchat.js startPaths).
    const paths = startPaths(ticket);
    const runCli = (o, cx) => {
      if (this.startBusy) return;
      if (s.source !== "daemon") return notify({ title: "This is sample data", body: "Start a factory (factory init) to start a ticket.", level: "info", timeout: 3500 });
      this.startBusy = o.id; cx.notify();
      this.cli(o.args).then((r) => {
        this.startBusy = null;
        notify(r.code === 0 ? { title: o.done, level: "info", timeout: 2500 } : { title: "That didn't work", body: TicketV2.why(r), level: "error" });
        cx.notify();
      });
    };
    // The prototype's empty state: a friendly heading and the start paths as cards.
    const startEl = () => paths && v_flex().id("start-paths").w_full().flex_none().pt(24).gap(12)
      .child(div().text_size(22).font_semibold().text_color(t.foreground).child("What are we building?"))
      .child(div().text_color(t.muted).max_w(520).child("Nothing has started on this ticket. Tell the ticket lead, or start it yourself. Nothing runs until you push it to the factory."))
      .child(h_flex().id("start-actions").gap(10).flex_wrap().children(paths.map((o) => v_flex().id(`start-${o.id}`).flex_1().min_w(150).p(12).gap(4).rounded(10).border(1)
        .border_color(o.id === "talk" ? t.accent : t.border).bg(t.background)
        .when(!this.startBusy, (el) => el.cursor_pointer().hover((st) => st.border_color(t.accent)).on_click((_e, cx) => runCli(o, cx))).tooltip(o.tip)
        .child(div().font_semibold().text_color(this.startBusy ? t.dim : t.foreground).child(this.startBusy === o.id ? "Starting…" : o.label))
        .child(div().text_size(12.5).text_color(t.muted).child(o.id === "talk" ? "Triage reads the ticket and the code and asks only what it can't settle." : "Skip triage and start on the blueprint now."))
        .when(o.id === "talk", (el) => el.child(div().text_size(11).text_color(t.accent).child("default"))))));
    // Triage is done and nothing has started: the prototype's pushbar sits just above the composer; what triage found,
    // the blueprint and why, its open questions, and Push to factory (`factory start`). With grooming.start: manual the daemon waits for this press.
    const brief = briefCard(ticket, page.files);
    const briefEl = () => brief && v_flex().id("brief-card").flex_none().w_full().px(20).py(10).gap(6).border_t(1).border_color(t.border).bg(t.background)
      .child(h_flex().w_full().max_w(780).gap(10).items_center()
        .child(div().flex_none().font_semibold().text_color(t.foreground).child("Brief is ready"))
        .child(h_flex().flex_1().min_w_0().gap(6).items_center().text_size(12.5).text_color(t.muted)
          .child("blueprint").child(div().font_family(mono).text_color(t.accent).child(brief.blueprint ?? "default"))
          .when(Boolean(brief.reason), (el) => el.child(div().flex_1().min_w_0().truncate().tooltip(brief.reason).child(brief.reason))))
        .child(div().id("brief-push").flex_none().px(12).py(6).rounded(6).border(1).text_size(12.5).font_semibold().border_color(t.accent)
          .bg(this.startBusy ? t.raised : t.accent).text_color(this.startBusy ? t.dim : t.background)
          .when(!this.startBusy, (el) => el.cursor_pointer().hover((st) => st.opacity(0.9)).on_click((_e, cx) => runCli(brief.push, cx))).tooltip(brief.push.tip)
          .child(this.startBusy === "push" ? "Starting…" : brief.push.label)))
      .child(div().text_color(brief.what ? t.foreground : t.dim).text_size(12.5).child(brief.what ?? brief.empty ?? "Triage wrote no summary."))
      .when(brief.questions.length > 0, (el) => el.child(v_flex().id("brief-questions").gap(2).text_size(12)
        .child(div().text_color(t.dim).child("Still open"))
        .children(brief.questions.map((q, i) => div().id(`brief-q-${i}`).text_color(askC).child(`? ${q}`)))))
      .when(Boolean(brief.file), (el) => el.child(div().id("brief-file").text_size(12).font_family(mono).text_color(t.accent).cursor_pointer()
        .hover((st) => st.text_color(t.foreground)).tooltip("GROOMING.md: open it").on_click((_e, cx) => { showFile(ticket, brief.file); cx.notify(); }).child(brief.file)));
    // After triage: its pick and why, as the prototype's triage row; chips change it (`factory pick`) until the ticket starts.
    const tpick = triagePick(ticket, page.files);
    const chipsFor = pickChips(ticket, tpick, (this.bps ?? []).map((b) => b.name));
    const pickEl = () => tpick && v_flex().id("triage-pick").w_full().flex_none().gap(4)
      .child(autoRow("triage-row", "triage", tpick.line, null, null))
      .when(chipsFor.length > 0, (el) => el.child(h_flex().id("pick-chips").gap(6).px(8).flex_wrap().text_size(11.5).items_center()
        .child(div().text_color(t.dim).child("Change blueprint:"))
        .children(chipsFor.map((o) => div().id(`pick-${o.id}`).px(7).py(1).rounded(5).border(1).border_color(t.border).text_color(t.muted).cursor_pointer()
          .hover((st) => st.border_color(t.accent)).on_click((_e, cx) => runCli(o, cx)).child(o.label)))));
    // What sits in the conversation's flow, in order, and what sits just above the composer. Each call builds fresh elements.
    // The budget's own rows (ticket redesign 25): the daemon's one warning, and a spent ticket's own "Your move" in place of the usual one.
    const budEls = () => budgetRows(ticket, bud).map((r, i) => autoRow(`dbud-${i}`, r.who, r.text, r.rest, null));
    const raise = bud?.spent ? raiseBudget(ticket) : null;
    const raiseNow = (cx) => {
      if (this.startBusy) return;
      if (s.source !== "daemon") return notify({ title: "This is sample data", body: "Start a factory (factory init) to raise a ticket's budget.", level: "info", timeout: 3500 });
      this.startBusy = "raise"; cx.notify();
      this.cli(raise.steps[0]).then((r1) => r1.code !== 0 ? r1 : this.cli(raise.steps[1])).then((r) => {
        this.startBusy = null;
        notify(r.code === 0 ? { title: raise.done, level: "info", timeout: 2500 } : { title: "That didn't work", body: TicketV2.why(r), level: "error" });
        cx.notify();
      });
    };
    const budMoveEl = () => raise && v_flex().id("budget-move").w_full().flex_none().p(14).px(16).gap(10).rounded(11).border(1).border_color(t.blocked).bg(t.surface)
      .child(h_flex().gap(10).items_center()
        .child(div().flex_none().px(6).rounded(5).border(1).border_color(t.blocked).text_size(11).text_color(t.blocked).font_semibold().child("YOUR MOVE"))
        .child(div().flex_1().min_w_0().font_semibold().text_size(14).text_color(t.foreground).child("Nothing is running. This ticket is out of budget.")))
      .child(div().text_color(t.muted).child(`What happened: it used ${bud.used}. The daemon parked it at the end of ${ticket.stage ?? "its stage"}. Everything it committed is kept.`))
      .child(h_flex().id("budget-actions").gap(8).flex_wrap()
        .child(div().id("budget-raise").flex_none().px(12).py(6).rounded(6).border(1).border_color(t.accent).text_size(12.5).font_semibold()
          .bg(this.startBusy ? t.raised : t.accent).text_color(this.startBusy ? t.dim : t.background)
          .when(!this.startBusy, (el) => el.cursor_pointer().hover((st) => st.opacity(0.9)).on_click((_e, cx) => raiseNow(cx)))
          .tooltip(`factory budget ${ticket.id} ${raise.text}, then factory answer ${ticket.id} restarts the stage`)
          .child(this.startBusy === "raise" ? "Raising…" : `Add budget and resume · ${raise.label}`))
        .child(div().id("budget-close").flex_none().px(12).py(6).rounded(6).border(1).border_color(t.border).text_size(12.5).text_color(t.foreground)
          .cursor_pointer().hover((st) => st.border_color(t.accent)).tooltip("factory drop: closes the ticket; its branch and commits stay")
          .on_click(() => this.act({ kind: "drop" }, ticket, s)).child("Close, keep the commits")))
      .child(div().text_size(12).text_color(t.dim).child(`Raises this ticket's budget to ${raise.label} (1.5×, what recovery.budget uses) and restarts the stage. The repo default budget.per_ticket stays.`));
    // A watched PR: its rows first (what the daemon, pre-judge and babysitter did), an escalation's card, then the usual rows; the merge card only when no comment needs you.
    const bsc = bsv ? { t, mono: cx.theme?.()?.typography?.mono ?? "Menlo", ticket, v: bsv, askC, files: page.files } : null;
    const bsRun = (steps, done, busy, cx2) => {
      if (this.bsBusy || this.startBusy) return;
      if (s.source !== "daemon") return notify({ title: "This is sample data", body: "Start a factory (factory init) to set a verdict on a review comment.", level: "info", timeout: 3500 });
      this.bsBusy = busy; cx2.notify();
      steps.reduce((p, args) => p.then((r) => (r.code !== 0 ? r : this.cli(args))), Promise.resolve({ code: 0 })).then((r) => {
        this.bsBusy = null; this.bsPick = null; this.bsInput.set_value?.("");
        notify(r.code === 0 ? { title: done, level: "info", timeout: 2500 } : { title: "That didn't work", body: TicketV2.why(r), level: "error" });
        cx2.notify();
      });
    };
    const bsm = bsc ? bsMove(ticket, bsv) : null;
    const bscb = bsc ? { busy: this.bsBusy, pick: this.bsPick, open: (url) => exec("open", [url]),
      input: () => div().id("bs-answer-box").flex_1().min_w_0().on_mouse_down("left", (_e, cx2) => cx2.stop_propagation())
        .child(Input.new(this.bsInput).w_full().h(32).px(9).rounded(6).border(1).border_color(t.border).bg(t.background).text_size(12.5).text_color(t.foreground)),
      setPick: (n, cx2) => { this.bsPick = n; cx2.notify(); },
      file: (name, cx2) => { showFile(ticket, name); cx2.notify(); },
      correct: (x, cx2) => bsRun([x.args], x.done, "correct", cx2),
      answer: (m, cx2) => {
        const o = m.options.find((x) => x.n === (this.bsPick ?? 1));
        const a = m.answer(o.verdict, this.bsInput.value?.() ?? "");
        bsRun(a.steps, a.done, "answer", cx2);
      } } : null;
    this.bsAnswer = bscb ? (cx2) => { const m = bsMove(ticket, bsv); if (m) bscb.answer(m, cx2); } : null;
    const bsFlowEls = () => (bsc ? BS.flowRows(bsc, bscb, autoRow) : []);
    const bsMoveEl = () => (bsm ? BS.moveCard(bsc, bscb) : null);
    const flowEls = () => bsc
      ? [...bsFlowEls(), ...actEls(), ...budEls(), bsMoveEl() ?? (bsv.state === "watch" || bsv.state === "away" ? moveEl() : null)].filter(Boolean)
      : [pickEl(), ...actEls(), ...budEls(), startEl(), raise ? budMoveEl() : moveEl()].filter(Boolean);
    const barEl = () => briefEl();
    const flowKey = JSON.stringify([move && [move.title, move.reason, move.options.length, this.pick], bud && [bud.level, bud.pct, bud.spent, this.startBusy], acts.map((a) => a.line), Boolean(paths), brief && [brief.what, brief.blueprint, brief.questions.length], tpick?.line, chipsFor.length, this.startBusy, this.text, bsv && [bsv.state, bsv.round, bsv.pr?.ci, bsv.parts, this.bsPick, this.bsBusy]]);
    const banner = turnBanner(ticket); banner.text = budgetBanner(banner.text, bud);
    const rb = rt ? reviewBanner(ticket, rpr, rstate) : bsv ? bsBanner(bsv, now) : null; // a review's own words per state, or the watched PR's; a parked one keeps the usual banner
    const rc = rt ? { t, mono: cx.theme?.()?.typography?.mono ?? "Menlo", ticket, pr: rpr, rstate, askC, bp, open: (url) => exec("open", [url]) } : null;
    const openBudget = (cx2) => { this.budOpen = true; setShared(PANEL_KEY, true); cx2.notify(); };
    const rcb = rt ? { busy: this.startBusy, press: (b, cx2) => {
      if (b.cmd) return runCli({ id: b.id, args: b.cmd, done: `Review started: ${b.cmd[2]}` }, cx2);
      if (b.url) return exec("open", [b.url]);
      if (b.file) { showFile(ticket, b.file); return cx2.notify(); }
      if (b.prefill) { this.chat.prefill(b.prefill); return cx2.notify(); }
      if (b.action) return this.act(b.action, ticket, s);
      return notify({ title: b.label, body: b.tip, level: "info", timeout: 4500 });
    } } : null;
    const rflow = () => [RV.findingsCard(rc), RV.moveCard(rc, rcb)].filter(Boolean);
    const rhead = () => RV.headRows(rc, autoRow);
    const rkey = rt && JSON.stringify([rstate, rpr?.verdict, rpr?.findings?.length, rpr?.budget?.fits, rpr?.pending_review, this.startBusy, Boolean(ticket.terminal), rpr?.risk?.reasons]);
    const open = panelOpen(shared(PANEL_KEY));
    const panel = panelShown(open, this.chatW);
    if (read && !checking() && (panel || this.tabOf(page) === "memory")) this.loadMemory(ticket, cx);
    if (s.source === "fixture") this.chat.load(ticket, false, cx, true); // the Sessions tab reads these rows even when the lead's chat shows
    // A smoke run's props (main.js): a search to run, the digest editor to open once it is read, or the budget card expanded.
    if (this.seed?.budget) { this.budOpen = true; this.seed.budget = false; }
    if (daemon && !checking() && panel && this.tabOf(page) === "memory") {
      if (this.seed?.search) { this.search.set_value?.(this.seed.search); this.query = this.seed.search; this.seed.search = null; this.recall(cx, true); }
      if (this.seed?.edit && this.memory?.id === ticket.id && !this.memory.error) { this.seed.edit = false; this.edit(cx, true); }
    }
    // The slim header (docs/prototypes, ticket redesign 12): the title and what acts on the whole ticket on one line,
    // then the blueprint, cost and budget chips, the ask and the shared links. No Overview · Chat · Diff switch.
    const hbtn = (id, text, key, on, active) => h_flex().id(id).flex_none().gap(5).px(9).py(2).rounded(6).border(1).items_center().text_size(12).cursor_pointer()
      .border_color(active ? t.accent : t.border).bg(active ? t.raised : t.background).text_color(active ? t.foreground : t.muted)
      .hover((st) => st.text_color(t.foreground)).on_click(on).child(text).when(Boolean(key), (el) => el.child(div().text_size(11).text_color(t.dim).child(key)));
    const started = !["grooming", "queued"].includes(ticket.state);
    const topEl = h_flex().id("views").flex_none().gap(6).px(16).py(7).items_center().border_b(1).border_color(t.border)
      .child(div().flex_1())
      .child(hbtn("btn-session", "+ Session", null, (_e, cx) => { page.runTab = "sessions"; setShared(PANEL_KEY, true); cx.notify(); }))
      .when(started, (el) => el.child(hbtn("btn-diff", "Diff", "d", () => act({ kind: "diff" }, ticket))))
      .when(Boolean(ticket.terminal), (el) => el.child(hbtn("btn-terminal", "Terminal", "e", () => peekAgent(ticket))))
      .child(hbtn("dock-toggle", "Dock", null, (_e, cx) => { this.dock.open = !this.dock.open; cx.notify(); }, this.dock.open))
      .child(hbtn("panel-toggle", "Run panel", PANEL_HINT, (_e, cx) => { setShared(PANEL_KEY, !open); cx.notify(); }, open));
    const headEl = v_flex().id("ticket-head").flex_none().gap(8).px(20).pt(12).pb(10).border_b(1).border_color(t.border)
      .child(div().id("title-text").min_w_0().text_size(16).font_semibold().text_color(t.foreground)
        .child(h_flex().items_start().gap(6).child(div().flex_none().text_color(t.dim).child(`#${ticket.id}`)).child(div().id("title-full").flex_1().min_w_0().tooltip(ticket.title).child(ticket.title))))
      .child(h_flex().id("chips").gap(6).flex_wrap().items_center()
        .children([...chips(ticket, s.factory.repo, files, now).flatMap((x) => (x.id === "blueprint" && bsv ? [x, bsChip(bsv)] : [x])), ...(repoBadge(s, ticket) ? [{ id: "repos", label: "repos", value: repoBadge(s, ticket) }] : [])].map(chipEl))
        .when(links.length > 0, (el) => el.children(links.map((l) => div().id(`shared-${l.file}`)
          .px(8).py(1).rounded(5).border(1).border_color(t.border).text_size(11.5).text_color(t.accent).cursor_pointer().hover((st) => st.bg(t.hover))
          .on_click(() => exec("open", [l.url])).child(l.label)))))
      .when(Boolean(short), (el) => el.child(div().id("ask-short").truncate().text_size(12).text_color(t.muted).child(short)))
      .when(strip.length > 0, (el) => el.child(div().id("chat-strip").child(stripEl())));
    const rvHead = rt && v_flex().id("ticket-head").flex_none().gap(8).px(20).pt(12).pb(10).border_b(1).border_color(t.border)
      .child(RV.headTitle(rc)).child(RV.headChips(rc, openBudget)).child(div().id("chat-strip").child(RV.headStrip(rc)));
    const headerEl = v_flex().id("ticket-header").flex_none().child(topEl).child(rt ? rvHead : headEl);
    const chatEl = rt ? this.chat.render(ticket, s, cx, true, { open, folded: open && !panel }, { flow: rflow, head: rhead, bar: () => null, key: rkey })
      : lead ? this.leadChat(page, ticket, t, now, { flow: flowEls, bar: barEl, mono })
      : this.chat.render(ticket, s, cx, true, { open, folded: open && !panel }, { flow: flowEls, bar: barEl, key: flowKey });
    const shell = v_flex().id("chat-shell").flex_1().min_h(0)
        .child(h_flex().id("turn-banner").flex_none().gap(8).px(20).py(7).items_center().border_b(1).border_color(t.border).text_size(12.5)
          .child(div().size(8).flex_none().rounded_full().bg(rb ? (rb.tone === "ask" ? askC : rb.tone === "work" ? t.accent : rb.tone === "ok" ? t.done : t.dim) : kind === "parked" ? t.blocked : banner.tone === "ask" ? askC : banner.tone === "work" ? t.accent : kind === "merged" || ticket.state === "merged" ? t.done : t.dim))
          .child(div().flex_none().font_semibold().text_color(t.foreground).child(rb ? rb.head : banner.text.split(" · ")[0]))
          .child(div().flex_1().min_w_0().truncate().text_color(t.muted).child(rb ? rb.rest : banner.text.split(" · ").slice(1).join(" · "))))
        .child(h_flex().id("chat-view").flex_1().min_h(0).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_size_change((size, cx) => { const w = Math.round(size.width); if (w !== this.chatW) { this.chatW = w; cx.notify(); } })
        .child(v_flex().flex_1().min_w_0().h_full()
          .child(div().flex_1().min_h(0).child(chatEl)))
        .when(panel, (el) => el.child(this.panelView(page, ticket, s, d, t, mono, now, { strip, sl, ck, waiting, short, kind, askC, lanes, grouped, picked, prs, extra, rules, started, sections, files, lead: leadInfo, rv: rt ? { c: rc, bp, intake: files["INTENT.md"], openBudget } : null, bs: bsc ? { c: bsc, cb: bscb, v: bsv } : null }))));
    // The dock (lib/dock.js) opens beside the page from the header: every file of the ticket, its diff.
    const body = this.dock.open ? h_resizable("ticket-dock").flex_1().min_h(0)
      .child(resizable_panel().child(shell))
      .child(resizable_panel().size(DOCK_W).size_range(260, 900).child(this.dockView(ticket, read, d, t, mono, cx)))
      : shell;

    return v_flex().size_full().text_size(13).rounded(10).bg(t.background).border(1).border_color(t.border).overflow_hidden()
      .track_focus(page.handle).on_mouse_down("left", () => page.handle.focus())
      .on_key_down((e, cx) => {
        // Bare keys only while the page itself has focus: typed in the chat's box, the answer box or the editor they stay there.
        if (this.typing || !page.handle.is_focused?.()) return;
        const a = pageKey(keyAction(e), ticket, kind);
        if (a && a.kind !== "move" && a.kind !== "open") { this.act(a, ticket, s); cx.stop_propagation(); }
      })
      .child(headerEl)
      .child(body);
  }

  // The Changes + ticket memory panel beside the chat (docs/prototypes/chat-v2): the files the
  // ticket changed, a click opening that file's diff; the digest, short, with Edit on Memory;
  // the journal's last events. What it says is lib/ticketchat.js chatPanel's.
  panelView(page, ticket, s, d, t, mono, now, run) {
    const p = chatPanel({ ticket, diff: d, memory: this.memory?.id === ticket.id ? this.memory : null, daemon: s.source === "daemon" || s.source === "fixture", now, events: 12 });
    const rv = run.rv; // a peer review's tabs and budget card (review.js)
    const bs = run.bs; // a watched PR's PR tab, Memory layer and budget line (babysit.js)
    const tab = rv ? reviewTab(page.runTab) : runTab(page.runTab);
    const tone = (k) => ({ ok: t.done, bad: t.ansi1, warn: t.blocked, ask: t.blocked, accent: t.accent, dim: t.dim })[k] ?? t.muted;
    const label = (text, right) => h_flex().gap(8).items_center().text_size(11).text_color(t.dim)
      .child(div().flex_1().child(text.toUpperCase())).when(Boolean(right), (el) => el.child(div().text_size(11.5).text_color(t.muted).child(right)));
    const note = (id, text) => div().id(id).text_size(12).text_color(t.dim).child(text);
    const STATUS_C = { A: t.done, D: t.ansi1, R: t.accent, M: t.accent };
    const file = (f, i) => h_flex().id(`chg-${i}`).gap(8).px(6).py(3).rounded(5).items_center().font_family(mono).text_size(12).cursor_pointer()
      .hover((st) => st.bg(t.hover)).tooltip(`${f.path}: open it`)
      .on_click((_e, cx) => { showFile(ticket, f.path); cx.notify(); })
      .child(div().w(10).flex_none().text_color(STATUS_C[f.status]).child(f.status))
      .child(div().flex_1().min_w_0().truncate().text_color(t.foreground).child(f.path))
      .child(div().flex_none().text_color(t.done).child(f.add ? `+${f.add}` : ""))
      .child(div().flex_none().text_color(t.ansi1).child(f.del ? `−${f.del}` : ""));
    const g = p.digest;
    const MARK = { done: ["✓", t.done], now: ["●", run.kind === "asks" || run.kind === "parked" ? run.askC : t.accent], next: ["○", t.dim] };
    const RESULT = { pass: ["✓", t.done], fail: ["✗", t.ansi1], broken: ["⚠", t.blocked], pending: ["○", t.dim] };
    const line = (id, [m, c], title, sub, right) => h_flex().id(id).gap(8).py(2).items_start().text_size(12)
      .child(div().w(12).flex_none().text_color(c).child(m))
      .child(v_flex().flex_1().min_w_0().child(div().text_color(t.foreground).child(title)).when(Boolean(sub), (el) => el.child(div().text_color(t.dim).child(sub))))
      .when(Boolean(right), (el) => el.child(div().flex_none().text_color(t.dim).child(right)));
    const section = (id, ...kids) => v_flex().id(id).gap(3).children(kids);
    // A parallel group: a bracket down its left, one lane per branch with its own status.
    const bracket = (i, r) => v_flex().id(`run-grp-${i}`).gap(2)
      .child(line(`run-st-${i}`, MARK[r.state] ?? MARK.next, r.name, `${r.branches.length} in parallel`, null))
      .child(v_flex().id(`run-grp-${i}-lanes`).ml(5).pl(10).gap(2).border_l(2).border_color(r.state === "now" ? run.askC : t.border)
        .children(r.branches.map((b, k) => line(`run-grp-${i}-b${k}`, MARK[b.state] ?? MARK.next, b.name, b.who, b.state === "now" ? "now" : b.state === "done" ? "done" : null))));
    const rows = this.chat.rows ?? [], daemon = s.source === "daemon"; // (sessions rows come from the sample folder on sample data)
    const sess = sessionRows(rows, now), add = newSession(ticket, rows, daemon);
    const close = ownChat(ticket, chatSessions(rows, ticket), daemon);
    // `factory chat <id>` starts or closes your session; the host re-reads the sessions after.
    const ownAct = (o, cx) => {
      if (this.ownBusy) return;
      this.ownBusy = o.action;
      cx.notify();
      this.cli(o.args).then((r) => {
        this.ownBusy = null;
        if (r.code !== 0) notify({ title: o.action === "open" ? "Your session didn't start" : "Your session didn't close", body: TicketV2.why(r), level: "error" });
        this.chat.key = null;
        cx.notify();
      });
    };
    const btn = (id, text, tip, on) => div().id(id).flex_none().px(9).py(4).rounded(6).border(1).border_color(t.border).text_size(12)
      .text_color(this.ownBusy ? t.dim : t.foreground).when(!this.ownBusy, (b) => b.cursor_pointer().hover((st) => st.border_color(t.accent)).on_click(on)).tooltip(tip).child(text);
    const panes = {
      sessions: () => sessionsTab({ t, mono, rows, ticket, status: state().status, now, kind: run.kind, add, close, ownBusy: this.ownBusy, onOwn: ownAct,
        onAttach: (x) => herdrRun("terminal.peek", { terminal: x.attach }), onReplay: (x) => exec("open", [x.transcript]),
        onWake: () => this.cli(leadSend(ticket, state().status, "Wake up and check the ticket.") ?? []).then(() => { this.chat.key = null; }) }),
      blueprint: () => !run.picked ? [section("run-stages", label("Stages"), note("stages-none", NO_BLUEPRINT))] : [
        blueprintStages({ t, mono, run, ticket, page }),
        section("run-plan", label("Plan", run.sl.length ? `${run.sl.filter((x) => x.state === "done").length} of ${run.sl.length}` : ""),
          ...(run.sl.length ? [...run.sl.slice(0, VIRTUAL_ROWS).map((x) => line(`run-slice-${x.n}`, MARK[x.state] ?? MARK.next, x.title, x.note, x.state === "done" ? "done" : x.state === "now" ? "now" : null)),
            ...(run.sl.length > VIRTUAL_ROWS ? [note("plan-more", `and ${run.sl.length - VIRTUAL_ROWS} more in SLICES.md`)] : [])]
            : [note("plan-empty", "No plan yet. The plan stage writes SLICES.md.")])),
      ],
      activity: () => activityTab({ t, mono, ticket: bs ? { ...ticket, events: bsEvents(ticket) } : ticket, run, now, askC: run.askC }),
      brief: () => briefTab({ t, mono, ticket, files: run.files, repo: s.factory.repo, waiting: run.waiting, askC: run.askC, liveAsk: run.kind === "asks" ? (ticket.needs?.text || "Its agent asks you in its terminal.") : null, readyRules: Boolean(this.rules?.length) && this.rules.every((r) => r.result === "pass") }),
      // A real factory: the full memory (digest, its search, Edit and Rebuild). Sample data: the short digest, read-only.
      memory: () => {
        if (bs) { const own = BS.verdictsLayer(bs.c), m = panes.memoryBase(); return own ? [...m.slice(0, -1), own, ...m.slice(-1)] : m; }
        return panes.memoryBase();
      },
      memoryBase: () => {
        if (s.source === "daemon") return run.extra.memory();
        // Sample data: the ticket's sample digest (cli/digest.json), read-only, and a lead that has cost something per wake.
        const m = this.memory?.id === ticket.id ? this.memory : null, v = m && !m.error ? digestView(m.digest, ticket.id, now) : null;
        const wakes = leadSleep(state().status, ticket)?.wakes ?? 0;
        return memoryTab({ t, mono, ticket, status: state().status, rows: [...rows, ...(wakes ? [{ agent: "lead", stage: "lead", usd: Math.round(wakes * 12) / 100 }] : [])], sample: true,
          m, v, editing: false, hitsEl: [], searchEl: null, noteEls: [], onOpen: (cx) => { showFile(ticket, "digest.md"); cx.notify(); } });
      },
      changes: () => changesTab({ t, mono, ticket, p, rules: this.rules, readyCount: readyCount(ticket), prs: () => section("run-prs", label("Pull requests", run.prs.length > 1 ? String(run.prs.length) : ""), ...run.extra.pr()), askC: run.askC }),
    };
    if (bs) panes.brief = () => BS.prTab(bs.c, bs.cb, now);
    if (rv) Object.assign(panes, {
      blueprint: () => RV.stagesTab(rv.c, rv.bp),
      brief: () => RV.prTab(rv.c, rv.intake),
      findings: () => RV.findingsTab(rv.c),
      changes: () => RV.changesTabRv(rv.c, d, (path, cx2) => { showFile(ticket, path); cx2.notify(); }),
    });
    // The pinned budget card (ticket redesign 25), above the tabs: the bar, the counts, and on click where it went and the real limits.
    const bud = budgetBar(ticket);
    const budC = bud && (bud.level === "out" ? t.blocked : bud.level === "warn" ? t.working : t.accent);
    const went = whereItWent(rows);
    const kv = (id, a, b) => v_flex().id(id).w_full().text_size(12).text_color(t.muted).child(div().child(a)).child(div().w_full().text_color(t.foreground).child(b));
    const budCard = () => bud && v_flex().id("budget-card").flex_none().px(14).py(8).gap(5).border_b(1).border_color(t.border).bg(t.background)
      .child(v_flex().id("budget-head").gap(5).cursor_pointer().on_click((_e, cx) => { this.budOpen = !this.budOpen; cx.notify(); })
        .child(h_flex().gap(8).items_baseline().text_size(12).text_color(t.muted)
          .child(div().font_semibold().text_color(t.foreground).child("Budget"))
          .child(div().flex_1().text_right().text_color(bud.level === "ok" ? t.muted : budC).child(bud.right))
          .child(div().flex_none().text_color(t.dim).child(this.budOpen ? "▾" : "▸")))
        .child(div().relative().w_full().h(6).rounded(3).bg(t.border)
          .child(div().h(6).w(`${(bud.fill * 100).toFixed(1)}%`).rounded(3).bg(budC))
          .child(div().absolute().top(-2).left(`${bud.tick * 100}%`).w(1).h(10).bg(t.dim)))
        .child(h_flex().gap(8).text_size(12).text_color(t.muted)
          .child(div().flex_1().min_w_0().truncate().child(bud.left))
          .child(div().flex_none().child(bud.session))))
      .when(bud.level === "warn" && !this.budOpen, (el) => el.child(div().id("budget-note").text_size(12).text_color(t.muted).pl(8).border_l(2).border_color(t.working)
        .child(`${bud.pct}% used. The daemon warned once. You are not asked until it hits 100%.`)))
      .when(bud.spent && !this.budOpen, (el) => el.child(div().id("budget-note").text_size(12).text_color(t.muted).pl(8).border_l(2).border_color(t.blocked)
        .child("100% used. Parked at the end of its stage, nothing lost. Your move is in the chat.")))
      .when(this.budOpen, (el) => el.child(v_flex().id("budget-detail").max_h(230).overflow_y_scroll().gap(6).mt(4).pt(8).border_t(1).border_color(t.border).border_dashed()
        .child(label("Where it went", went.length ? `$${ticket.usd.toFixed(2)}` : ""))
        .children(went.length ? went.map((w, i) => h_flex().id(`budget-where-${i}`).gap(8).items_center().text_size(12).text_color(t.muted)
          .child(div().flex_1().min_w_0().truncate().child(w.name))
          .child(div().w(90).h(4).flex_none().rounded(2).bg(t.border).child(div().h(4).w(`${(w.share * 100).toFixed(0)}%`).rounded(2).bg(t.muted)))
          .child(div().w(44).flex_none().text_right().text_color(t.dim).child(w.cost)))
          : [note("budget-where-none", "No cost per session yet: the sessions list has no cost for this ticket. The budget counts tokens for the whole ticket, not per session.")])
        .child(label("Limits", "this ticket"))
        .child(kv("budget-limit", "Per ticket", `${bud.limit} (budget.per_ticket)`))
        .child(kv("budget-warn", "Warn at", `${Math.round(bud.warnAt * 100)}%, once, never asks (budget.warn_at)`))
        .child(kv("budget-stop", "At 100%", "parks at the end of its stage and asks you; commits kept"))
        .child(kv("budget-rec", "Recovery", "if on and at most half done: raised 1.5× once, resumed (recovery.budget)"))
        .child(note("budget-keys", "Config: budget.per_ticket · budget.warn_at · recovery.budget. Dollars are shown, not limited: the budget counts input and output tokens."))
        .children(bs ? BS.roundBudgetRows(bs.c, bsRoundBudget(bs.v)) : [])));
    const runCtl = runControl(ticket);
    // The page's mouse-down focuses the page, which would take focus from the chat's message box.
    return v_flex().id("chat-panel").w(PANEL_W).flex_none().h_full().border_l(1).border_color(t.border).bg(t.surface)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .when(Boolean(bud) && !rv, (el) => el.child(budCard()))
      .when(Boolean(rv), (el) => el.child(RV.budgetCard(rv.c, this.budOpen, (cx2) => { this.budOpen = !this.budOpen; cx2.notify(); }) ?? div()))
      .child(h_flex().id("run-tabs").flex_none().px(8).pt(8).gap(0).items_center().border_b(1).border_color(t.border).text_size(12)
        .children((rv ? REVIEW_RUN_TABS : bs ? RUN_TABS.map((x) => (x.id === "brief" ? { ...x, title: "PR · review" } : x)) : RUN_TABS).map((x) => div().id(`run-tab-${x.id}`).flex_none().whitespace_nowrap().px(6).py(5).cursor_pointer().border_b(2)
          .border_color(x.id === tab.id ? t.accent : t.surface).text_color(x.id === tab.id ? t.foreground : t.muted)
          .hover((st) => st.text_color(t.foreground)).on_click((_e, cx) => { page.runTab = x.id; cx.notify(); }).child(x.title)))
        .child(div().flex_1())
        .when(!rv && !runCtl.hidden, (el) => el.child(div().id("run-control").flex_none().mr(6).px(8).py(2).rounded(5).border(1).border_color(t.border).text_size(12)
          .text_color(runCtl.disabled || this.busy === "resume" ? t.dim : t.foreground).tooltip(runCtl.reason)
          .when(!runCtl.disabled && this.busy !== "resume", (b) => b.cursor_pointer().hover((st) => st.border_color(t.accent)).on_click((_e, cx) => (runCtl.kind === "resume" ? this.resume(ticket, cx) : act({ kind: "pause" }, ticket))))
          .child(this.busy === "resume" ? "Resuming…" : runCtl.label)))
        .child(div().id("panel-close").px(6).py(2).rounded(5).cursor_pointer().text_color(t.muted)
          .hover((st) => st.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => { setShared(PANEL_KEY, false); cx.notify(); }).child("×")))
      .child(v_flex().id(`panel-scroll-${tab.id}`).flex_1().min_h(0).overflow_y_scroll().px(12).py(12).gap(14).children(panes[tab.id]()));
  }

  // The Diff view: the ticket's diff as the d window draws it (factory-diff), from the same
  // `factory diff` the right column's file list reads. A file clicked in the panel shows alone.
  diffView(ticket, daemon, d, t, mono, pick) {
    const parsed = d?.raw != null ? parseDiff(d.raw, 3000) : null;
    const only = pick !== undefined ? pick : this.diffFile?.id === ticket.id ? this.diffFile.path : null;
    let cur = null;
    const rows = !parsed ? [] : only ? parsed.rows.filter((r) => (r.kind === "file" ? (cur = r.file.path) : cur) === only) : parsed.rows;
    const one = only && parsed?.files.find((f) => f.path === only);
    const note = ["grooming", "queued"].includes(ticket.state) ? `#${ticket.id} hasn't started; no diff yet.`
      : !daemon ? "Sample data: a real ticket's diff shows here."
      : !d ? "Reading the diff…" : d.error ? d.error : !parsed.rows.length ? "No changes yet."
      : only && !rows.length ? `${only} is past the first 3000 lines: open the diff in a window (d).` : null;
    const row = (r, i) => {
      if (r.kind === "file") return h_flex().id(`dr-${i}`).w_full().h(26).flex_none().px(12).gap(10).items_center().bg(t.surface).border_t(1).border_color(t.border)
        .child(div().flex_1().min_w_0().truncate().font_semibold().text_color(t.foreground).child(r.file.path))
        .child(div().text_color(t.done).child(`+${r.file.add}`)).child(div().text_color(t.ansi1).child(`−${r.file.del}`));
      if (r.kind === "@") return div().id(`dr-${i}`).w_full().px(12).h(20).flex_none().truncate().bg(t.raised).text_color(t.dim).child(r.text);
      return h_flex().id(`dr-${i}`).w_full().h(20).flex_none().gap(10).when(r.kind === "+", (e) => e.bg(t.done + "18")).when(r.kind === "-", (e) => e.bg(t.ansi1 + "18"))
        .child(div().w(40).flex_none().text_right().text_color(t.dim).child(String(r.number)))
        .child(div().w(10).flex_none().text_color(r.kind === "+" ? t.done : r.kind === "-" ? t.ansi1 : t.dim).child(r.kind === " " ? "" : r.kind))
        .child(div().flex_1().min_w_0().whitespace_nowrap().overflow_hidden().text_color(t.foreground).child(r.text));
    };
    return v_flex().id("diff-view").flex_1().min_h(0)
      .child(h_flex().flex_none().px(16).py(8).gap(10).items_center().border_b(1).border_color(t.border).text_size(12.5)
        .child(div().flex_1().min_w_0().truncate().text_color(t.muted).child(one ? `${one.path} · +${one.add} −${one.del}`
          : parsed?.files.length ? `${parsed.files.length} file${parsed.files.length > 1 ? "s" : ""} · +${parsed.add} −${parsed.del}${parsed.cut ? ` · first 3000 lines` : ""}` : "Diff"))
        .when(Boolean(only), (el) => el.child(div().id("diff-all").px(10).py(4).rounded(6).border(1).border_color(t.border).cursor_pointer().text_color(t.foreground)
          .hover((st) => st.border_color(t.accent)).on_click((_e, cx) => { this.diffFile = null; cx.notify(); }).child("All files")))
        .child(div().id("diff-window").px(10).py(4).rounded(6).border(1).border_color(t.border).cursor_pointer().text_color(t.foreground)
          .hover((st) => st.border_color(t.accent)).on_click(() => act({ kind: "diff" }, ticket)).child("Open in a window  d")))
      .child(note ? div().px(16).py(12).text_color(t.dim).child(note)
        : v_flex().id("diff-rows").flex_1().min_h(0).overflow_y_scroll().font_family(mono).text_size(12).children(rows.map(row)));
  }
}
