// The V2 Ticket page (docs/prototypes/ticket-v2), drawn when the V2_UI gate is on (v2UI in
// lib/model.js). Left: what the ticket is and where it stands. Right: what its agent is doing
// now, its live terminal or the question it waits on, the files it changed and its journal.
// main.js keeps the files and the tab; this keeps the live parts (the terminal's tail, the
// diff, the ready rules), the answer box, and the Memory tab (the digest, its edit, the search).
// Over both columns, the Overview · Chat · Diff switch (docs/prototypes/chat-v2): Chat is the
// ticket's agent as a chat (factory-chat's view, copied into ./chat by sync.sh), Diff the
// ticket's diff as the d window draws it. Beside the chat, the Changes + ticket memory panel
// (⌘⌥0, or Changes in the chat's head): the files changed, each opening its diff, and the
// digest, short, with the journal's last events.
import { div } from "gpui-kit";
import { h_flex, v_flex, h_resizable, resizable_panel, v_virtual_list, Scrollbar, TextView, InputState, Input, EditorState, Editor } from "gpui-base";
import { theme, exec, hc, run as herdrRun, notify, checking, shared, setShared, readTextFile } from "herdr";
import { parseStatusMd, repoBadge, prLinks, prColor, watchNote, crossRepoCards, sharedLinks, questionCards } from "./lib/model.js";
import { root, state, peekAgent, act, ask, showFile } from "./lib/store.js";
import { keyAction } from "./lib/keys.js";
import { cliCommand, answerResumeAsk, dropAsk, talkable } from "./lib/actions.js";
import { V2_TABS, ticketKind, waitsOnYou, stageStrip, chips, askShort, askSource, slices, checks, checkCount, readyRules, readyCount,
  diffFiles, cut, activity, agentLine, tokenBar, tail, terminalQuestion, answerKeys, buttons, pageKey,
  mdSections, digestView, hitRows, memoryKey, rebuildAsk } from "./lib/ticketv2.js";
import CLI from "./lib/cli.js"; // written by scripts/sync.sh

const TITLE_LINE = 23; // the title's line height, px: its box is two of them
import { parseDiff } from "./lib/diff.js";
import { DOCK_TABS, DOCK_W, treeRows, dirsOf } from "./lib/dock.js";
import { ticketViews, defaultView, turnBanner, yourMove, RUN_TABS, runTab, leadOn, leadSleep, leadStatus, leadSend, leadEvents, leadLine, daemonActions, blankStart, startPaths, briefCard, blueprintPicked, interviewStrip, triagePick, pickChips, NO_BLUEPRINT, diffPrs, diffArgs, askedView, chatPanel, sessionRows, newSession, ownChat, chatSessions, panelOpen, panelShown, VIEW_KEY, OPEN_KEY, PANEL_KEY, PANEL_W, PANEL_HINT } from "./lib/ticketchat.js";
import { laneRows, laneStates } from "./lib/blueprints.js";
import { TicketChat } from "./chat/host.js"; // mods/factory-chat/chat/, copied by scripts/sync.sh

const TAIL_MS = 2000; // the live terminal's tail, while it shows
const SECTION_CHUNK = 20; // markdown sections drawn at first; "Show more" adds this many
const VIRTUAL_ROWS = 40; // past this many plan or check rows, only the visible ones are built
const VIRTUAL_VIEW = 520; // the scrolling box's height, px
const ROW_H = 44; // one plan or check row, px
const CLI_MS = 20000; // the diff and the ready rules, at most this often per ticket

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
    this.prDiffs = {}; // "<ticket id>:<pr number>" → that PR's diff, as this.diff
    this.diffPr = null; // the PR the lead's Diff view shows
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
    this.diffFile = null; // { id, path }: the Diff view shows this one file (a click in the panel)
  }

  // What the page's keys skip while you type: the answer box, the search box or the digest editor.
  focus(where, on) { this.typing = on ? where : this.typing === where ? false : this.typing; }

  // From the page's init: an InputState needs a live host call, so it can't wait for render.
  init() {
    this.tabs = new Map(); // "<factory root>#<ticket id>" → the tab you left it on
    this.input = InputState.new({ placeholder: "Or type your own answer…" });
    this.input.on("change", (_e, cx) => { this.text = this.input.value(); cx.notify(); });
    this.input.on("focus", () => this.focus("answer", true));
    this.input.on("blur", () => this.focus("answer", false));
    this.input.on("submit", (_e, cx) => this.send(cx));
    this.leadInput = InputState.new({ placeholder: "Message the ticket lead…" });
    this.leadInput.on("focus", () => this.focus("lead", true));
    this.leadInput.on("blur", () => this.focus("lead", false));
    this.leadInput.on("submit", (_e, cx) => this.sendLead(cx));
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
    const c = cliCommand(CLI, root(), args);
    const run = o.stdin == null ? exec(c.command, c.args, { timeout: o.timeout ?? 30000 })
      : exec("sh", ["-c", 't=$1; shift; printf "%s" "$t" | "$@"', "factory-digest", o.stdin, c.command, ...c.args], { timeout: o.timeout ?? 30000 });
    return run.catch((e) => ({ code: 1, stdout: "", stderr: String(e) }));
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
    if (to.open === "tab") { page.tab = to.tab; cx.notify(); return; }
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
        // The lead's Diff view: one diff per PR of an N-PR ticket.
        for (const p of diffPrs(ticket, state().status) ?? []) this.prDiffs[`${ticket.id}:${p.number}`] = parse(await run(diffArgs(ticket, p.number)));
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
      .child(diffTab ? this.diffView(ticket, daemon, d, t, mono, this.diffFile?.id === ticket.id ? this.diffFile.path : null) : fileEl);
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

  // The lead's Chat view: LEAD.md and the lead's events, and a box that talks only to the lead.
  leadChat(page, ticket, t, now) {
    const evs = activity(leadEvents(ticket).map((e) => e), now, 50).reverse();
    return v_flex().id("lead-chat").flex_1().min_w_0().min_h(0)
      .child(v_flex().id("lead-scroll").flex_1().min_h(0).overflow_y_scroll().px(16).py(12).gap(8)
        .child(div().text_size(12).text_color(t.dim).child("You talk to the ticket lead here. It reads what you write at its next run; agents on the ticket stay out of this chat."))
        .when(Boolean(leadSleep(state().status, ticket)?.asleep), (el) => el.child(div().id("lead-asleep").font_family(t.typography?.mono ?? "Menlo").text_size(12).text_color(t.muted).child(leadSleep(state().status, ticket).text)))
        .child(page.files["LEAD.md"] ? TextView.markdown(`md-lead-${ticket.id}-${page.files["LEAD.md"].length}`, page.files["LEAD.md"]) : div().text_color(t.dim).child("No LEAD.md yet: the daemon writes it once the lead sees the ticket."))
        .children(evs.map((e, i) => h_flex().id(`le-${i}`).gap(10).text_size(12).child(div().w(48).flex_none().text_color(t.dim).child(e.time)).child(div().flex_1().min_w_0().text_color(t.foreground).child(e.text)))))
      .child(h_flex().id("lead-box").flex_none().gap(8).px(16).py(10).border_t(1).border_color(t.border)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(div().flex_1().min_w_0().child(Input.new(this.leadInput).w_full().h(32).px(9).rounded(6).border(1).border_color(t.border).bg(t.background).text_size(12.5).text_color(t.foreground)))
        .child(div().id("lead-send").flex_none().px(12).py(5).rounded(6).border(1).border_color(t.border).cursor_pointer().text_color(t.foreground)
          .hover((st) => st.border_color(t.accent)).on_click((_e, cx) => this.sendLead(cx)).child("Send")));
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
    // A ticket opens on the tab its state is about: the PR when it's ready, the questions when it waits on you.
    // Back on a ticket you had open (in this factory or another), on the tab you left it on.
    const key = `${root()}#${ticket.id}`;
    if (this.opened !== key && this.opened !== ticket.id) { // a bare id: a smoke run's prop, keep its tab
      if (this.opened) this.tabs.set(this.opened, page.tab);
      page.tab = this.tabs.get(key) ?? (kind === "ready" ? "4" : waitsOnYou(kind) ? "3" : "1");
    }
    this.opened = key;
    const daemon = s.source === "daemon";
    const showTail = daemon && ticket.terminal && (kind === "working" || kind === "asks");
    const live = showTail ? { id: ticket.id, terminal: ticket.terminal } : null;
    if (live?.terminal !== this.live?.terminal) { this.live = live; this.lines = null; this.pick = null; }
    if (daemon && !checking()) { this.loadCli(ticket, kind, cx); this.loadBlueprints(cx); }
    const bp = this.bps?.find((b) => b.name === ticket.blueprint) ?? null;
    const lanes = bp ? laneStates(laneRows(bp), ticket.stage ?? null) : [];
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
    // Rows of one fixed height: past VIRTUAL_ROWS of them only the visible ones are built, in a box that scrolls.
    const rows = (key, items, build) => items.length <= VIRTUAL_ROWS ? items.map((x, i) => build(x, i))
      : [div().relative().h(VIRTUAL_VIEW).child(v_virtual_list(`${key}-rows-${ticket.id}`, items.length, ROW_H, (i) => String(i),
          (range) => items.slice(range.start, range.end).map((x, i) => build(x, range.start + i).h(ROW_H).overflow_hidden())).size_full())
        .child(Scrollbar.vertical(`${key}-rows-${ticket.id}`).viewport_from_layout().absolute().inset_0())];
    const pill = (id, text, onClick, tone) => h_flex().id(id).flex_none().px(9).py(4).rounded(6).border(1).text_size(12).cursor_pointer()
      .border_color(tone === "primary" ? t.accent : tone === "warn" ? t.blocked : t.border).text_color(tone === "primary" ? t.accent : tone === "warn" ? t.blocked : t.foreground)
      .bg(t.background).hover((st) => st.border_color(t.accent)).on_click((_e, cx) => onClick(cx)).child(text);

    // ── left ──────────────────────────────────────────────────────────────
    const chipEl = (c) => h_flex().id(`chip-${c.id}`).gap(4).px(8).py(2).rounded(5).border(1).text_size(11.5)
      .border_color(c.tone === "warn" ? t.blocked : t.border).text_color(c.tone === "warn" ? t.blocked : t.muted)
      .when(Boolean(c.url), (el) => el.cursor_pointer().hover((st) => st.bg(t.hover)).on_click(() => exec("open", [c.url])))
      .when(Boolean(c.label), (el) => el.child(div().child(c.label)))
      .child(div().text_color(c.tone === "warn" ? t.blocked : t.foreground).child(c.value));
    const base = stageStrip(stages, ticket, kind);
    // A blueprint with a parallel group draws its own stages (a bracket, a line per branch); else STATUS.md's.
    const nowOf = base.find((x) => x.state === "now");
    const picked = blueprintPicked(ticket); // no blueprint yet: no pipeline, only the interview
    const strip = !picked ? interviewStrip() : grouped ? lanes.map((r) => ({ name: r.name, state: r.state, branches: r.branches,
      sub: r.state === "now" ? (nowOf?.sub ?? "") : r.state === "done" ? (base.find((x) => x.name.toLowerCase() === r.name)?.sub ?? "") : "",
      pulse: r.state === "now" && Boolean(nowOf?.pulse), asks: r.state === "now" && Boolean(nowOf?.asks) })) : base;
    const stripEl = strip.length > 0 && h_flex().id("strip").rounded(8).border(1).border_color(t.border).overflow_hidden()
      .children(strip.map((st, i) => {
        const c = st.state === "now" ? (st.asks ? askC : t.accent) : st.state === "done" ? t.foreground : t.dim;
        // The stage in hand takes the room its name needs; the others share what's left.
        return v_flex().id(`st-${i}`).when(st.state === "now", (el) => el.flex_none().max_w(200)).when(st.state !== "now", (el) => el.flex_1().min_w_0()).px(10).py(7).gap(1).when(i > 0, (el) => el.border_l(1).border_color(t.border))
          .when(st.state === "now", (el) => el.bg(st.asks ? `${askC}22` : `${t.accent}1f`))
          .child(h_flex().gap(6).items_center().min_w_0()
            .when(st.state === "done", (el) => el.child(div().flex_none().text_color(t.done).child("✓")))
            .when(st.pulse, (el) => el.child(div().size(7).flex_none().rounded_full().bg(c).loop("opacity", { from: 1, to: 0.3, period: 1400 })))
            .child(div().truncate().text_size(12.5).font_semibold().text_color(c).child(st.name)))
          .child(div().truncate().text_size(11.5).text_color(t.muted).child(st.sub || " "))
          .when(Boolean(st.branches), (el) => el.child(v_flex().id(`st-${i}-lanes`).mt(2).ml(2).pl(6).border_l(2).border_color(t.border).gap(1)
            .children(st.branches.map((b, k) => h_flex().id(`st-${i}-b${k}`).gap(5).min_w_0().text_size(11.5)
              .child(div().flex_none().text_color(b.state === "done" ? t.done : b.state === "now" ? c : t.dim).child(b.state === "done" ? "✓" : b.state === "now" ? "●" : "○"))
              .child(div().truncate().text_color(b.state === "next" ? t.dim : t.foreground).child(b.name))))));
      }));

    const sl = slices(files["SLICES.md"], ticket, kind);
    const ck = checks(files["EVIDENCE.md"]);
    const waiting = questionCards(ticket);
    const prs = prLinks(ticket, s.factory.repo);
    const counts = {
      plan: sl.length ? `${sl.filter((x) => x.state === "done").length} of ${sl.length}` : "",
      checks: checkCount(ck), questions: waiting.length ? String(waiting.length) : kind === "asks" ? "1" : "",
      pr: prs.length > 1 ? String(prs.length) : prs[0]?.text ?? "", ask: "",
    };
    const tab = V2_TABS.find((x) => x.key === page.tab) ?? V2_TABS[0];
    if (daemon && tab.id === "memory" && !checking()) {
      this.loadMemory(ticket, cx);
      // A smoke run's props (main.js): a search to run, or the editor to open once the digest is read.
      if (this.seed?.search) { this.search.set_value?.(this.seed.search); this.query = this.seed.search; this.seed.search = null; this.recall(cx, true); }
      if (this.seed?.edit && this.memory?.id === ticket.id && !this.memory.error) { this.seed.edit = false; this.edit(cx, true); }
    }
    const mark = (state) => ({ done: ["✓", t.done], now: ["●", kind === "asks" || kind === "parked" ? askC : t.accent], next: ["○", t.dim] })[state];
    const row = (id, [m, c], title, note, right) => h_flex().id(id).gap(10).px(10).py(7).rounded(7).items_start().hover((st) => st.bg(t.hover))
      .child(div().w(14).flex_none().text_color(c).child(m))
      .child(v_flex().flex_1().min_w_0().gap(1).child(div().text_color(t.foreground).child(title))
        .when(Boolean(note), (el) => el.child(div().text_size(12).text_color(t.muted).child(note))))
      .when(Boolean(right), (el) => el.child(div().flex_none().text_size(12).text_color(t.dim).child(right)));
    const RESULT = { pass: ["✓", t.done], fail: ["✗", t.ansi1], broken: ["⚠", t.blocked], pending: ["○", t.dim] };
    const panes = {
      plan: () => sl.length
        ? [...rows("plan", sl, (x) => row(`slice-${x.n}`, mark(x.state), x.title, x.note, x.state === "done" ? "done" : x.state === "now" ? "now" : "—")),
          div().px(10).text_size(12).text_color(t.dim).child("From SLICES.md, the plan agent's.")]
        : [empty(files["SLICES.md"] ? "SLICES.md lists no slices." : "No plan yet. The plan stage writes SLICES.md.")],
      checks: () => ck.length ? rows("checks", ck, (c, i) => row(`check-${i}`, RESULT[c.result], c.name, c.detail, c.when)) : [empty("No checks have run yet.")],
      questions: () => [
        ...(kind === "asks" ? [row("q-live", ["?", askC], terminalQuestion(this.lines ?? [])?.question || ticket.needs?.text || "Its agent asks you in its terminal.", "Waiting on you, in the live terminal", null)] : []),
        ...waiting.map((q) => row(`q-${q.label}`, ["?", askC], q.text, `Waiting on you · ${q.who}`, q.label)),
        ...(files["GATES.md"] ? [div().pt(6).px(10).child(label("Answered and decided")), v_flex().id("gates").px(10).gap(2).children(sections("gates", files["GATES.md"]))]
          : !waiting.length && kind !== "asks" ? [empty("No questions yet.")] : []),
      ],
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
            .child(div().text_color(t.foreground).child(ticket.title))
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
        const head = h_flex().id("digest-head").gap(6).px(4).pt(10).items_center()
          .child(div().flex_1().min_w_0().child(label(v?.state === "inherited" ? `Digest · #${m.digest.from}'s` : "Digest", v?.age)))
          .when(Boolean(v) && v.state !== "none", (el) => el.child(div().id("digest-open").flex_none().font_family(t.typography?.mono ?? "Menlo").text_size(12).text_color(t.accent).cursor_pointer()
            .hover((st) => st.text_color(t.foreground)).tooltip("digest.md: open it").on_click((_e, cx) => { showFile(ticket, "digest.md"); cx.notify(); }).child("digest.md")))
          .children(editing ? [pill("digest-save", this.busy === "save" ? "Saving…" : "Save", (cx) => this.save(cx), "primary"), pill("digest-cancel", "Cancel", (cx) => { this.editing = null; cx.notify(); })]
            : [pill("digest-edit", "Edit", (cx) => this.edit(cx)), pill("digest-rebuild", this.busy === "rebuild" ? "Rebuilding…" : "Rebuild", (cx) => this.rebuild(cx), v?.edited ? "warn" : null)]);
        const notes = (v?.notes ?? []).map((n, i) => div().id(`digest-note-${i}`).px(4).text_size(12).text_color(i === 0 && v.state === "inherited" ? t.blocked : t.muted).child(n));
        const body = editing
          ? [v_flex().id("digest-editor").mx(4).h(340).rounded(6).border(1).border_color(t.accent).bg(t.background).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .child(Editor.new(this.editor).size_full()),
            div().px(4).text_size(11.5).text_color(t.dim).child("Fix what's wrong, delete what isn't true. Saved as yours: every rewrite after keeps your corrections and leaves out what you removed.")]
          : !m ? [empty("Reading the digest…")] : m.error ? [empty(m.error)]
          : v.state === "none" ? [] : [v_flex().id("digest").px(4).gap(2).children(sections("digest", v.text))];
        const sl = leadSleep(state().status, ticket);
        const wakeEl = sl ? [div().id("lead-wakes").px(4).font_family(t.typography?.mono ?? "Menlo").text_size(12).text_color(t.muted).child(`${sl.memory} · ${sl.asleep ? "asleep" : "awake"}`)] : [];
        return [searchEl, ...hitsEl, ...wakeEl, head, ...notes, ...body];
      },
    };
    const links = sharedLinks(ticket);
    const short = askShort(files);
    const left = v_flex().id("ticket-left").flex_1().min_w_0().h_full().px(22).py(18).gap(14).overflow_y_scroll()
      // The number on its own line, then the title in at most two whole lines: a fixed line height and a
      // box exactly two lines tall, so the cut falls between lines. (The number and title shared a
      // wrapping row: a long title wrapped below the number and the box cut its line in half.)
      .child(v_flex().id("title").gap(2)
        .child(div().id("title-id").text_size(12).text_color(t.dim).child(`#${ticket.id}`))
        .child(div().id("title-text").line_height(`${TITLE_LINE}px`).max_h(2 * TITLE_LINE).overflow_hidden()
          .text_size(17).font_semibold().text_color(t.foreground).child(ticket.title)))
      .child(h_flex().id("chips").gap(6).flex_wrap().children([...chips(ticket, s.factory.repo, files, now), ...(repoBadge(s, ticket) ? [{ id: "repos", label: "repos", value: repoBadge(s, ticket) }] : [])].map(chipEl)))
      .when(Boolean(short), (el) => el.child(div().id("ask-short").text_color(t.muted).child(short)))
      .when(Boolean(ticket.warning), (el) => el.child(div().id("budget-warning").text_size(12).text_color(t.blocked).child(`Budget: ${ticket.warning}`)))
      .when(links.length > 0, (el) => el.child(h_flex().id("shared").gap(6).flex_wrap().items_center()
        .child(div().text_size(12).text_color(t.dim).child("Shared on claude.ai"))
        .children(links.map((l) => div().id(`shared-${l.file}`).px(8).py(1).rounded(5).border(1).border_color(t.border).text_size(12)
          .text_color(t.accent).cursor_pointer().hover((st) => st.bg(t.hover)).on_click(() => exec("open", [l.url])).child(l.label)))))
      .when(Boolean(stripEl), (el) => el.child(stripEl))
      .child(h_flex().id("tabs").gap(2).border_b(1).border_color(t.border)
        .children(V2_TABS.map((x) => h_flex().id(`tab-${x.key}`).flex_none().gap(4).px(10).py(6).cursor_pointer().border_b(2)
          .border_color(x.key === tab.key ? t.accent : t.background).text_color(x.key === tab.key ? t.foreground : t.muted)
          .hover((st) => st.text_color(t.foreground)).on_click((_e, cx) => { page.tab = x.key; cx.notify(); })
          .child(x.title).when(Boolean(counts[x.id]), (el) => el.child(div().text_size(11.5).text_color(t.dim).child(counts[x.id])))))
        .child(div().flex_1())
        .child(div().flex_none().text_size(11.5).text_color(t.dim).child("⌘⌥1–6")))
      .child(v_flex().id(`pane-${tab.id}`).gap(2).children(panes[tab.id]()));

    // ── right ─────────────────────────────────────────────────────────────
    const who = agentLine(ticket, kind, ticket.events, now);
    const bar = tokenBar(ticket);
    const agentEl = v_flex().id("agent").px(16).py(14).gap(8).border_b(1).border_color(t.border)
      .child(h_flex().gap(10).items_center()
        .child(div().size(9).flex_none().rounded_full().bg(tone(who.tone)))
        .child(div().flex_1().min_w_0().truncate().font_semibold().text_color(t.foreground).child(who.who))
        .child(div().flex_none().text_size(12).text_color(t.muted).child(who.time)))
      .child(v_flex().gap(2)
        .child(h_flex().h(5).rounded(3).bg(t.border).overflow_hidden()
          .child(div().h_full().w(`${(bar.input * 100).toFixed(1)}%`).bg(bar.warn ? t.blocked : t.accent)))
        .child(h_flex().h(3).rounded(2).bg(t.border).overflow_hidden()
          .child(div().h_full().w(`${(bar.output * 100).toFixed(1)}%`).bg(t.done))))
      .child(h_flex().gap(8).text_size(11.5).text_color(t.muted)
        .child(div().flex_1().min_w_0().truncate().child(bar.left))
        .when(Boolean(bar.right), (el) => el.child(div().flex_none().child(bar.right))));

    const mono = cx.theme?.()?.typography?.mono ?? "Menlo";
    const termEl = kind === "working" && ticket.terminal && v_flex().id("live-terminal").mx(16).mt(12).rounded(8).border(1).border_color(t.border).bg(t.background)
      .child(h_flex().gap(8).px(10).py(6).border_b(1).border_color(t.border).text_size(11.5).text_color(t.dim)
        .child(div().flex_1().child(`live · ${ticket.terminal} · read-only`))
        .child(div().id("open-terminal").text_color(t.accent).cursor_pointer().on_click(() => peekAgent(ticket)).child("open  e")))
      .child(v_flex().id("tail").px(12).py(8).max_h(250).overflow_y_scroll().font_family(mono).text_size(11.5).text_color(t.muted)
        .children(!daemon ? [div().text_color(t.dim).child("Sample data: no live terminal to show.")]
          : this.lines == null ? [div().text_color(t.dim).child("Reading the terminal…")]
          : this.lines.slice(-14).map((l, i) => div().id(`tl-${i}`).whitespace_nowrap().overflow_hidden().text_color(/^\s*⏺/.test(l) ? t.foreground : /^\s*✻/.test(l) ? t.accent : t.muted).child(l || " "))));

    // The inline question card: the question the agent asks (its options from the live screen), or a
    // parked ticket's questions. Your own words go in the box; Send answers.
    let qEl = null;
    if (waitsOnYou(kind)) {
      const tq = kind === "asks" ? terminalQuestion(this.lines ?? []) : null;
      const qs = kind === "asks" ? [tq?.question || ticket.needs?.text || "Its agent asks you in its terminal."]
        : waiting.length ? waiting.map((q) => `${waiting.length > 1 ? `${q.label} · ` : ""}${q.text}`) : [ticket.needs?.text ?? "It stopped."];
      const opts = tq?.options ?? [];
      const talk = talkable(ticket);
      qEl = v_flex().id("question").mx(16).mt(12).p(12).gap(8).rounded(8).border(1).border_color(askC).bg(t.surface)
        .child(h_flex().gap(8).text_size(11).font_semibold().text_color(askC)
          .child(div().flex_1().child((kind === "asks" ? `${ticket.agent ?? ticket.stage ?? "its agent"} asks in its terminal` : waiting.length ? "parked question" : "parked").toUpperCase()))
          .child(div().text_color(t.dim).child(kind === "asks" ? "1 / 1" : `${qs.length} open`)))
        .children(qs.map((q, i) => div().id(`qt-${i}`).font_semibold().text_color(t.foreground).child(q)))
        .children(opts.map((o) => h_flex().id(`opt-${o.n}`).gap(8).px(9).py(7).rounded(6).border(1).items_start().cursor_pointer()
          .border_color(this.pick === o.n ? askC : t.border).when(this.pick === o.n, (el) => el.bg(`${askC}22`))
          .hover((st) => st.border_color(askC)).on_click((_e, cx) => { this.pick = this.pick === o.n ? null : o.n; cx.notify(); })
          .child(div().w(18).flex_none().text_size(11).text_color(t.dim).child(`${o.n}.`))
          .child(v_flex().flex_1().min_w_0().child(div().text_color(t.foreground).child(o.label))
            .when(Boolean(o.detail), (el) => el.child(div().text_size(12).text_color(t.muted).child(o.detail))))))
        .child(h_flex().gap(8).items_center()
          .child(this.input ? div().id("answer-box").flex_1().min_w_0().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(this.input).w_full().h(32).px(9).rounded(6).border(1).border_color(t.border).bg(t.background).text_size(12.5).text_color(t.foreground)) : div().flex_1())
          .child(div().id("send").px(11).py(6).rounded(6).border(1).border_color(askC).text_color(askC).text_size(12.5).cursor_pointer()
            .hover((st) => st.opacity(0.85)).on_click((_e, cx) => this.send(cx)).child(kind === "asks" ? "Send" : "Answer & resume")))
        .child(div().text_size(11.5).text_color(t.dim).child(kind === "asks"
          ? "Typed into the live terminal, the same as answering there; it opens after."
          : `Restarts ${ticket.state === "grooming" ? "grooming" : ticket.stage ?? "its stage"} with your answer${talk ? "; u talks it through in a fresh session instead" : ""}.`));
    }

    const rules = kind === "ready" && v_flex().id("ready-rules").px(16).pt(14).gap(4)
      .child(label("Ready rules", this.rules?.length ? `${this.rules.filter((r) => r.result === "pass").length} of ${this.rules.length}` : null))
      .children(this.rules?.length ? this.rules.map((r, i) => h_flex().id(`rule-${i}`).gap(8).items_start()
        .child(div().w(14).flex_none().text_color(RESULT[r.result === "skipped" ? "pending" : r.result][1]).child(RESULT[r.result === "skipped" ? "pending" : r.result][0]))
        .child(div().flex_1().min_w_0().text_color(t.foreground).child(r.rule)).child(div().text_size(12).text_color(t.dim).child(r.detail)))
        : [div().text_size(12).text_color(t.muted).child(readyCount(ticket) ? `${readyCount(ticket)} pass.` : "The pr stage checks them.")]);

    const d = this.diffFor === ticket.id ? this.diff : null;
    const STATUS_C = { A: t.done, D: t.ansi1, R: t.accent, M: t.accent };
    const filesEl = !["grooming", "queued"].includes(ticket.state) && v_flex().id("files").px(16).pt(14).gap(3)
      .child(label("Files changed", d?.text))
      .children(!daemon ? [div().text_size(12).text_color(t.dim).child("Sample data: d shows a real ticket's diff.")]
        : !d ? [div().text_size(12).text_color(t.dim).child("Reading the diff…")]
        : d.error ? [div().text_size(12).text_color(t.dim).child(d.error)]
        : !d.files.length ? [div().text_size(12).text_color(t.dim).child("No changes yet.")]
        : [...d.files.slice(0, 8).map((f, i) => h_flex().id(`file-${i}`).gap(8).font_family(mono).text_size(12).items_center().cursor_pointer().hover((st) => st.bg(t.hover))
            .on_click((_e, cx) => { showFile(ticket, f.path); cx.notify(); })
            .child(div().w(10).flex_none().text_color(STATUS_C[f.status]).child(f.status))
            .child(div().flex_1().min_w_0().truncate().text_color(t.foreground).child(f.path))
            .child(div().flex_none().text_color(t.done).child(f.add ? `+${f.add}` : ""))
            .child(div().flex_none().text_color(t.ansi1).child(f.del ? `−${f.del}` : ""))),
          ...(d.files.length > 8 ? [div().text_size(12).text_color(t.dim).child(`and ${d.files.length - 8} more · d shows them all`)] : [])]);

    const feed = activity(ticket.events, now, 8);
    const activityEl = v_flex().id("activity").px(16).pt(14).pb(12).gap(1)
      .child(label("Activity"))
      .children(feed.length ? feed.map((e, i) => h_flex().id(`ev-${i}`).gap(8).py(2).text_size(12).items_start()
        .child(div().w(44).flex_none().text_right().text_color(t.dim).child(e.time))
        .child(div().w(14).flex_none().text_color(tone(e.tone)).child(e.mark))
        .child(div().flex_1().min_w_0().text_color(t.muted).child(e.text)))
        : [div().text_size(12).text_color(t.dim).child("Nothing in the journal yet.")]);

    const btns = buttons(ticket, kind);
    const button = (b) => h_flex().id(`btn-${b.id}`).gap(6).px(11).py(6).rounded(6).border(1).items_center().cursor_pointer().text_size(12.5)
      .border_color(b.tone === "primary" ? t.accent : b.tone === "ask" ? askC : t.border).bg(t.background)
      .text_color(b.tone === "primary" ? t.accent : b.tone === "ask" ? askC : t.foreground)
      .hover((st) => st.border_color(t.accent)).on_click(() => this.act(b.action, ticket, s))
      .child(b.label).child(div().text_size(11).text_color(t.dim).child(b.key));
    const refresh = h_flex().id("btn-refresh").px(11).py(6).rounded(6).border(1).border_color(t.border).bg(t.background).cursor_pointer().text_size(12.5)
      .text_color(t.muted).hover((st) => st.border_color(t.accent)).on_click(() => page.refresh(ticket, cx)).child(page.refreshing ? "Refreshing…" : "Refresh");

    const right = v_flex().id("ticket-right").flex_1().min_w_0().h_full().bg(t.surface).border_l(1).border_color(t.border)
      .child(v_flex().id("right-scroll").flex_1().min_h(0).overflow_y_scroll()
        .child(agentEl)
        .when(Boolean(leadStatus(s)), (el) => { const ls = leadStatus(s), l = leadOn(s) ? leadLine(ticket) : null;
          return el.child(v_flex().id("lead-line").px(16).py(10).gap(3).border_b(1).border_color(t.border).text_size(12)
            .child(label("Ticket lead", div().text_color(ls.on ? t.done : t.dim).child(ls.text)))
            .when(Boolean(l), (e) => e.child(div().text_color(t.muted).child(l.last)).children(l.prs.map((x, i) => div().id(`lp-${i}`).text_color(t.dim).child(x))))); })
        .when(Boolean(termEl), (el) => el.child(termEl))
        .when(Boolean(qEl), (el) => el.child(qEl))
        .when(Boolean(rules), (el) => el.child(rules))
        .when(Boolean(filesEl), (el) => el.child(filesEl))
        .child(activityEl))
      .child(h_flex().id("actions").flex_none().gap(8).flex_wrap().px(16).py(12).border_t(1).border_color(t.border)
        .children(btns.map(button)).child(div().flex_1()).child(refresh));

    // ── Overview · Chat · Diff ───────────────────────────────────────────
    const views = ticketViews(s) ?? [];
    // A sidebar click asked for this ticket on Chat (factory-tickets, lib/sidebar.js threadTarget).
    const ask = shared(OPEN_KEY);
    if (askedView(ask, ticket.id, now) && ask.at !== this.asked) { this.asked = ask.at; page.view = ask.view; }
    const view = views.some((v) => v.id === page.view) ? page.view : defaultView(views);
    if (view !== "diff") this.diffFile = null;
    // The sidebar reads which view shows, to open its threads on Chat while it does.
    // Written from a task after the frame: Herdr drops a setShared made while drawing.
    if (!checking() && shared(VIEW_KEY) !== view && this.publishing !== view) {
      this.publishing = view;
      cx.spawn(async (cx) => {
        await new Promise((done) => cx.timer.after(0, done));
        this.publishing = null;
        if (shared(VIEW_KEY) !== view) setShared(VIEW_KEY, view);
      });
    }
    const lead = leadOn(s);
    const move = yourMove(ticket, { question: kind === "asks" ? terminalQuestion(this.lines ?? []) : null, waiting, blueprint: bp });
    const moveEl = move && v_flex().id("your-move").flex_none().mx(16).my(10).p(12).gap(8).rounded(8).border(1).border_color(askC).bg(t.surface)
      .child(h_flex().gap(8).text_size(11).font_semibold().text_color(askC).child(div().flex_1().child("YOUR MOVE")))
      .child(div().font_semibold().text_color(t.foreground).child(move.title))
      .child(div().text_color(t.muted).child(move.reason))
      .children(move.options.map((o) => h_flex().id(`mv-opt-${o.n}`).gap(8).px(9).py(7).rounded(6).border(1).items_start().cursor_pointer()
        .border_color(this.pick === o.n ? askC : t.border).when(this.pick === o.n, (el) => el.bg(`${askC}22`))
        .hover((st) => st.border_color(askC)).on_click((_e, cx) => { this.pick = this.pick === o.n ? null : o.n; cx.notify(); })
        .child(div().w(18).flex_none().text_size(11).text_color(t.dim).child(`${o.n}.`))
        .child(v_flex().flex_1().min_w_0().child(div().text_color(t.foreground).child(o.label))
          .when(Boolean(o.detail), (el) => el.child(div().text_size(12).text_color(t.muted).child(o.detail))))))
      .when(Boolean(move.input), (el) => el
        .child(h_flex().gap(8).items_center()
          .child(this.input ? div().id("move-answer-box").flex_1().min_w_0().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(this.input).w_full().h(32).px(9).rounded(6).border(1).border_color(t.border).bg(t.background).text_size(12.5).text_color(t.foreground)) : div().flex_1())
          .child(div().id("move-send").px(11).py(6).rounded(6).border(1).border_color(askC).text_color(askC).text_size(12.5).cursor_pointer()
            .hover((st) => st.opacity(0.85)).on_click((_e, cx) => this.send(cx)).child(move.input.submit)))
        .child(div().text_size(11.5).text_color(t.dim).child(move.input.hint)))
      .child(h_flex().id("move-actions").gap(8).flex_wrap().children(move.buttons.map((b) => button(b))));
    const acts = daemonActions(ticket.events, now, 3);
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
    const startEl = paths && v_flex().id("start-paths").flex_none().mx(16).my(10).p(12).gap(8).rounded(8).border(1).border_color(t.border).bg(t.surface)
      .child(div().text_size(11).font_semibold().text_color(t.dim).child("START"))
      .child(div().text_color(t.muted).child("Nothing has started on this ticket. Pick how it begins."))
      .child(h_flex().id("start-actions").gap(8).flex_wrap().children(paths.map((o) => div().id(`start-${o.id}`).px(11).py(6).rounded(6).border(1).text_size(12.5)
        .border_color(o.id === "talk" ? t.accent : t.border).text_color(this.startBusy ? t.dim : o.id === "talk" ? t.accent : t.foreground).bg(t.background)
        .when(!this.startBusy, (el) => el.cursor_pointer().hover((st) => st.border_color(t.accent)).on_click((_e, cx) => runCli(o, cx))).tooltip(o.tip)
        .child(this.startBusy === o.id ? "Starting…" : o.label))));
    // Triage is done and nothing has started: what it found, the blueprint and why, its open questions, and
    // Push to factory (`factory start`). With grooming.start: manual the daemon waits for this press.
    const brief = briefCard(ticket, page.files);
    const briefEl = brief && v_flex().id("brief-card").flex_none().mx(16).my(10).p(12).gap(6).rounded(8).border(1).border_color(t.border).bg(t.surface)
      .child(div().text_size(11).font_semibold().text_color(t.dim).child("BRIEF"))
      .child(div().text_color(brief.what ? t.foreground : t.dim).child(brief.what ?? brief.empty ?? "Triage wrote no summary."))
      .child(h_flex().gap(6).items_center().text_size(12).child(div().text_color(t.dim).child("Blueprint"))
        .child(div().font_family(mono).text_color(t.accent).child(brief.blueprint ?? "default"))
        .when(Boolean(brief.reason), (el) => el.child(div().flex_1().min_w_0().truncate().text_color(t.muted).tooltip(brief.reason).child(brief.reason))))
      .when(brief.questions.length > 0, (el) => el.child(v_flex().id("brief-questions").gap(2).text_size(12)
        .child(div().text_color(t.dim).child("Still open"))
        .children(brief.questions.map((q, i) => div().id(`brief-q-${i}`).text_color(askC).child(`? ${q}`)))))
      .child(h_flex().id("brief-actions").gap(8).items_center()
        .child(div().id("brief-push").px(11).py(6).rounded(6).border(1).text_size(12.5).border_color(t.accent).bg(t.background)
          .text_color(this.startBusy ? t.dim : t.accent)
          .when(!this.startBusy, (el) => el.cursor_pointer().hover((st) => st.bg(t.hover)).on_click((_e, cx) => runCli(brief.push, cx))).tooltip(brief.push.tip)
          .child(this.startBusy === "push" ? "Starting…" : brief.push.label))
        .when(Boolean(brief.file), (el) => el.child(div().id("brief-file").text_size(12).font_family(mono).text_color(t.accent).cursor_pointer()
          .hover((st) => st.text_color(t.foreground)).tooltip("GROOMING.md: open it").on_click((_e, cx) => { showFile(ticket, brief.file); cx.notify(); }).child(brief.file))));
    // After triage: its pick and why, as a quiet row; chips change it (`factory pick`) until the ticket starts.
    const tpick = triagePick(ticket, page.files);
    const chipsFor = pickChips(ticket, tpick, (this.bps ?? []).map((b) => b.name));
    const pickEl = tpick && v_flex().id("triage-pick").flex_none().gap(4).px(24).py(4)
      .child(h_flex().gap(8).px(8).py(2).rounded(5).border(1).border_dashed().border_color(t.border).items_center().text_size(11.5)
        .child(div().flex_none().text_color(t.dim).child("↻"))
        .child(div().flex_1().min_w_0().truncate().text_color(t.dim).tooltip(tpick.line).child(tpick.line)))
      .when(chipsFor.length > 0, (el) => el.child(h_flex().id("pick-chips").gap(6).px(8).flex_wrap().text_size(11.5).items_center()
        .child(div().text_color(t.dim).child("Change blueprint:"))
        .children(chipsFor.map((o) => div().id(`pick-${o.id}`).px(7).py(1).rounded(5).border(1).border_color(t.border).text_color(t.muted).cursor_pointer()
          .hover((st) => st.border_color(t.accent)).on_click((_e, cx) => runCli(o, cx)).child(o.label)))));
    const banner = turnBanner(ticket);
    const dprs = diffPrs(ticket, s);
    const pr = dprs?.find((p) => p.number === this.diffPr) ?? dprs?.[0];
    const open = panelOpen(shared(PANEL_KEY));
    const panel = view === "chat" && !lead && panelShown(open, this.chatW);
    if (panel && daemon && !checking()) this.loadMemory(ticket, cx);
    const switchEl = h_flex().id("views").flex_none().gap(10).px(16).py(7).items_center().border_b(1).border_color(t.border)
      .child(div().flex_1().min_w_0().truncate().text_size(12.5).text_color(t.muted)
        .child(view === "overview" ? " " : `#${ticket.id} ${ticket.title}`))
      .child(h_flex().id("view-switch").flex_none().rounded(6).border(1).border_color(t.border).overflow_hidden()
        .children(views.map((v, i) => div().id(`view-${v.id}`).px(10).py(2).text_size(12).cursor_pointer().when(i > 0, (el) => el.border_l(1).border_color(t.border))
          .bg(v.id === view ? t.raised : t.background).text_color(v.id === view ? t.foreground : t.muted)
          .hover((st) => st.text_color(t.foreground)).on_click((_e, cx) => { page.view = v.id; cx.notify(); })
          .child(v.title))))
      .when(view === "overview", (el) => el.child(div().id("dock-toggle").flex_none().px(10).py(2).rounded(6).border(1).border_color(t.border).text_size(12).cursor_pointer()
        .bg(this.dock.open ? t.raised : t.background).text_color(this.dock.open ? t.foreground : t.muted).hover((st) => st.text_color(t.foreground))
        .on_click((_e, cx) => { this.dock.open = !this.dock.open; cx.notify(); }).child("Dock")))
      .child(div().flex_none().text_size(11.5).text_color(t.dim).child("⌘⌥7–9"));
    const chatEl = !lead && (view === "chat" || this.chat.entity) && this.chat.render(ticket, s, cx, view === "chat", { open, folded: open && !panel });
    // The page focuses itself on mouse down; inside the chat (and its panel) that would pull focus
    // out of its message box right after a click puts it there, so the chat keeps its own clicks.
    const body = view === "chat" && lead ? this.leadChat(page, ticket, t, now)
      : view === "chat" ? v_flex().id("chat-shell").flex_1().min_h(0)
        .when(Boolean(stripEl), (el) => el.child(div().id("chat-strip").flex_none().px(16).py(8).border_b(1).border_color(t.border).child(stripEl)))
        .child(h_flex().id("turn-banner").flex_none().gap(8).px(16).py(5).items_center().border_b(1).border_color(t.border).text_size(12)
          .child(div().size(7).flex_none().rounded_full().bg(banner.tone === "ask" ? askC : banner.tone === "work" ? t.accent : t.dim))
          .child(div().flex_1().min_w_0().truncate().text_color(banner.tone === "idle" ? t.muted : t.foreground).child(banner.text)))
        .child(h_flex().id("chat-view").flex_1().min_h(0).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_size_change((size, cx) => { const w = Math.round(size.width); if (w !== this.chatW) { this.chatW = w; cx.notify(); } })
        .child(v_flex().flex_1().min_w_0().h_full()
          .child(div().flex_1().min_h(0).child(chatEl))
          .when(Boolean(pickEl), (el) => el.child(pickEl))
          .when(acts.length > 0, (el) => el.child(v_flex().id("daemon-actions").flex_none().gap(3).px(16).py(6)
            .children(acts.map((a, i) => h_flex().id(`dact-${i}`).gap(8).px(8).py(2).rounded(5).border(1).border_dashed().border_color(t.border).items_center().text_size(11.5)
              .child(div().flex_none().text_color(t.dim).child(a.mark))
              .child(div().flex_1().min_w_0().truncate().text_color(t.dim).tooltip(a.text).child(a.line))
              .child(div().flex_none().font_family(mono).text_color(t.dim).child(a.time))))))
          .when(Boolean(startEl), (el) => el.child(startEl))
          .when(Boolean(briefEl), (el) => el.child(briefEl))
          .when(Boolean(moveEl), (el) => el.child(moveEl)))
        .when(panel, (el) => el.child(this.panelView(page, ticket, s, d, t, mono, now, { strip, sl, ck, waiting, short, kind, askC, lanes, grouped, picked }))))
      : view === "diff" && pr ? v_flex().id("diff-prs").flex_1().min_h(0)
        .child(h_flex().flex_none().gap(6).px(16).py(6).border_b(1).border_color(t.border).children(dprs.map((p) => div().id(`pr-${p.number}`).px(10).py(2).rounded(6).border(1)
          .border_color(p.number === pr.number ? t.accent : t.border).text_size(12).cursor_pointer().text_color(p.number === pr.number ? t.foreground : t.muted)
          .on_click((_e, cx) => { this.diffPr = p.number; this.diffFile = null; cx.notify(); }).child(p.label))))
        .child(this.diffView(ticket, daemon, this.prDiffs[`${ticket.id}:${pr.number}`] ?? null, t, mono))
      : view === "diff" ? this.diffView(ticket, daemon, d, t, mono)
      : this.dock.open ? h_resizable("ticket-dock").flex_1().min_h(0)
        .child(resizable_panel().child(h_flex().size_full().child(left).child(right)))
        .child(resizable_panel().size(DOCK_W).size_range(260, 900).child(this.dockView(ticket, daemon, d, t, mono, cx)))
      : h_flex().id("overview").flex_1().min_h(0).child(left).child(right);

    return v_flex().size_full().text_size(13).rounded(10).bg(t.background).border(1).border_color(t.border).overflow_hidden()
      .track_focus(page.handle).on_mouse_down("left", () => page.handle.focus())
      .on_key_down((e, cx) => {
        if (this.typing || view === "chat") return; // keys typed in a box, the editor or the chat stay there
        if (/^[1-6]$/.test(e.key) && !e.modifiers.platform && !e.modifiers.control && !e.modifiers.alt) { page.tab = e.key; page.view = "overview"; cx.stop_propagation(); cx.notify(); return; }
        const a = pageKey(keyAction(e), ticket, kind);
        if (a && a.kind !== "move" && a.kind !== "open") { this.act(a, ticket, s); cx.stop_propagation(); }
      })
      .child(switchEl)
      .child(body);
  }

  // The Changes + ticket memory panel beside the chat (docs/prototypes/chat-v2): the files the
  // ticket changed, a click opening that file's diff; the digest, short, with Edit on Memory;
  // the journal's last events. What it says is lib/ticketchat.js chatPanel's.
  panelView(page, ticket, s, d, t, mono, now, run) {
    const p = chatPanel({ ticket, diff: d, memory: this.memory?.id === ticket.id ? this.memory : null, daemon: s.source === "daemon", now, events: 12 });
    const tab = runTab(page.runTab);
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
    const rows = this.chat.rows ?? [], daemon = s.source === "daemon";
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
      sessions: () => [
        section("run-sessions", label("Sessions", sess.length ? `${sess.filter((x) => x.live).length} live` : ""),
          ...(sess.length ? sess.map((x) => h_flex().id(`sess-${x.id}`).gap(8).py(3).items_center().text_size(12)
            .child(div().size(7).flex_none().rounded_full().bg(x.live ? t.working : t.dim))
            .child(v_flex().flex_1().min_w_0().child(div().truncate().text_color(t.foreground).child(x.name))
              .child(div().text_color(t.dim).child([x.state, x.time, x.cost].filter(Boolean).join(" · "))))
            .when(Boolean(x.badge), (el) => el.child(div().flex_none().px(5).rounded(4).text_size(10.5).font_family(mono).border(1).border_color(t.accent).text_color(t.accent).child(x.badge)))
            .when(Boolean(x.attach), (el) => el.child(div().id(`sess-attach-${x.id}`).flex_none().px(8).py(2).rounded(5).border(1).border_color(t.border).cursor_pointer()
              .text_color(t.foreground).hover((st) => st.border_color(t.accent)).tooltip(`Open ${x.attach}`)
              .on_click(() => herdrRun("terminal.peek", { terminal: x.attach })).child("Attach"))))
            : [note("sessions-empty", "No sessions yet.")])),
        h_flex().id("sess-actions").gap(8)
          .when(Boolean(add), (el) => el.child(btn("sess-new", this.ownBusy === "open" ? "Starting…" : add.label, add.tip, (_e, cx) => ownAct(add, cx))))
          .when(close?.action === "close", (el) => el.child(btn("sess-close", this.ownBusy === "close" ? "Closing…" : close.label, close.tip, (_e, cx) => ownAct(close, cx)))),
        note("sessions-yours", "Your own session runs your claude in the ticket's worktree. The factory never restarts or answers it."),
      ],
      blueprint: () => !run.picked ? [section("run-stages", label("Stages"), note("stages-none", NO_BLUEPRINT))] : [
        section("run-stages", label("Stages"),
          ...(run.grouped ? run.lanes.flatMap((r, i) => r.branches ? [bracket(i, r)] : [line(`run-st-${i}`, MARK[r.state] ?? MARK.next, r.label ? `${r.name} · ${r.label}` : r.name, [r.irreversible ? "can't be undone" : null, r.gate === "human" ? "waits for you" : null].filter(Boolean).join(" · "), null)])
          : run.strip.length ? run.strip.map((st, i) => line(`run-st-${i}`, MARK[st.state] ?? MARK.next, st.name, st.sub, null)) : [note("stages-empty", "No stages yet.")])),
        section("run-plan", label("Plan", run.sl.length ? `${run.sl.filter((x) => x.state === "done").length} of ${run.sl.length}` : ""),
          ...(run.sl.length ? run.sl.map((x) => line(`run-slice-${x.n}`, MARK[x.state] ?? MARK.next, x.title, x.note, x.state === "done" ? "done" : x.state === "now" ? "now" : null))
            : [note("plan-empty", "No plan yet. The plan stage writes SLICES.md.")])),
      ],
      activity: () => [
        section("run-checks", label("Checks", checkCount(run.ck)),
          ...(run.ck.length ? run.ck.map((c, i) => line(`run-check-${i}`, RESULT[c.result] ?? RESULT.pending, c.name, c.detail, c.when)) : [note("checks-empty", "No checks have run yet.")])),
        section("panel-journal", label("Journal"),
          ...(p.events.length ? p.events.map((e, i) => h_flex().id(`pev-${i}`).gap(8).py(1).text_size(12).items_start()
            .child(div().w(40).flex_none().text_right().text_color(t.dim).child(e.time))
            .child(div().w(12).flex_none().text_color(tone(e.tone)).child(e.mark))
            .child(div().flex_1().min_w_0().text_color(t.muted).child(e.text))
            .when(Boolean(e.who), (el) => el.child(div().flex_none().px(5).rounded(4).text_size(10.5).font_family(mono)
              .border(1).border_color(e.who === "daemon" ? t.accent : t.border).text_color(e.who === "daemon" ? t.accent : t.dim).child(e.who))))
            : [note("journal-empty", "Nothing in the journal yet.")])),
      ],
      brief: () => [
        section("run-ask", label("The ask"), run.short ? div().text_size(12).text_color(t.foreground).child(run.short) : note("ask-empty", "No ask recorded.")),
        section("run-questions", label("Questions", run.waiting.length ? `${run.waiting.length} waiting` : ""),
          ...(run.waiting.length ? run.waiting.map((q) => line(`run-q-${q.label}`, ["?", run.askC], q.text, `Waiting on you · ${q.who}`, q.label))
            : run.kind === "asks" ? [line("run-q-live", ["?", run.askC], ticket.needs?.text || "Its agent asks you in its terminal.", "Waiting on you, in the live terminal", null)]
            : [note("questions-empty", "No questions yet.")])),
      ],
      memory: () => [section("panel-memory", label("Ticket memory", g.age),
        ...(g.note ? [note("digest-note", g.note)] : []),
        ...g.sections.map((sec, i) => v_flex().id(`digest-sec-${i}`).gap(1)
          .when(Boolean(sec.heading), (el) => el.child(div().text_size(11.5).font_semibold().text_color(t.muted).child(sec.heading)))
          .children(sec.lines.map((l, j) => div().id(`digest-line-${i}-${j}`).text_size(12).text_color(t.foreground).child(l)))),
        h_flex().id("memory-files").gap(10).children(["digest.md"].map((n) => div().id(`memory-file-${n}`).text_size(12).font_family(mono).text_color(t.accent).cursor_pointer()
          .hover((st) => st.text_color(t.foreground)).tooltip(`${n}: open it`).on_click((_e, cx) => { showFile(ticket, n); cx.notify(); }).child(n))),
        h_flex().child(div().id("edit-on-memory").flex_none().px(9).py(4).rounded(6).border(1).border_color(t.border).text_size(12).cursor_pointer()
          .text_color(t.foreground).hover((st) => st.border_color(t.accent))
          .on_click((_e, cx) => { page.view = "overview"; page.tab = "6"; cx.notify(); }).child("Edit on Memory")))],
      changes: () => [section("panel-changes", label("Changes", p.changes.total),
        ...(p.changes.note ? [note("changes-note", p.changes.note)] : []), ...p.changes.files.map(file))],
    };
    // The page's mouse-down focuses the page, which would take focus from the chat's message box.
    return v_flex().id("chat-panel").w(PANEL_W).flex_none().h_full().border_l(1).border_color(t.border).bg(t.surface)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(h_flex().flex_none().px(12).pt(8).gap(2).items_center().flex_wrap().border_b(1).border_color(t.border).text_size(12)
        .children(RUN_TABS.map((x) => div().id(`run-tab-${x.id}`).px(7).py(5).cursor_pointer().border_b(2)
          .border_color(x.id === tab.id ? t.accent : t.surface).text_color(x.id === tab.id ? t.foreground : t.muted)
          .hover((st) => st.text_color(t.foreground)).on_click((_e, cx) => { page.runTab = x.id; cx.notify(); }).child(x.title)))
        .child(div().flex_1())
        .child(div().text_color(t.dim).child(PANEL_HINT))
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
