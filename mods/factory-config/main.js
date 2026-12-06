import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { theme, exec, run, updates, watchFolder, checking, notify, home, appHome, shared, setShared } from "herdr";
import { daemonView, pendingNotes } from "./lib/model.js";
import { globalFiles, globalPrecedence, fileBadge, checkoutOf, maintainerAsk, newUIRow, schemaLine, GLOBAL_TOP } from "./lib/configfiles.js";
import { FileView, listFiles, badgesFor, badgedRow, viewerLabels, viewerDetail, setOpenTarget } from "./lib/fileview.js";
import { SETTINGS, visibleSections, navItems, editorOptions, claudeOptions, noteStatus } from "./lib/settings.js";
import { cliCommand } from "./lib/actions.js";
import CLI from "./lib/cli.js"; // written by scripts/sync.sh
import { root, status, act, ask, allOn } from "./lib/store.js";
import { RepoScope } from "./lib/repoconfig.js";
import { pickOne } from "./lib/pickone.js";
import { keyAction, clamp } from "./lib/keys.js";
import { NO_UPDATES, parseCheck, factoryState, herdrState, herdrNotes, summary, checkLabel, installedRows, behindCommits, UPDATE_ASK } from "./lib/updates.js";

// The Settings page, one entry in the menu, two scopes behind a switch under its header. Global
// (~/.factory): the Daemon and Updates cards, then three tabs. Settings draws lib/settings.js's
// schema (switches, editors, Claude Code binaries); Files is the ~/.factory viewer (agents, skills,
// shared steps, the account's files), the selected one read-only, ⌘O to edit it in your own editor;
// Pending notes is what agents queued for each other. Repo (the shown repo's .factory/): lib/repoconfig.js's
// Overview and Files. The scope is remembered per session (SCOPE_KEY); with nothing chosen it is the repo's
// while a factory is shown, global under All factories.
// The switches are not file edits: New UI and New sidebar (V2_UI, V2_SIDEBAR in config.yaml), Ticket leads.
const SWITCH_ID = { V2_UI: "new-ui", V2_SIDEBAR: "new-sidebar", "ticket_lead.enabled": "ticket-lead" };
const switchId = (key) => SWITCH_ID[key] ?? key;
const SCOPE_KEY = "factory.settings-scope"; // "global" | "repo", set by a click on the switch
const PAGE_MAX = 1040; // the page's centered column, as the prototype's
const mono = () => theme().typography?.mono ?? "Menlo";

export default class FactoryConfig extends View {
  // ~/.factory. `herdr-app check` has none: it shows the sample repo's folder, so the list draws rows.
  get dir() {
    return checking() ? `${appHome()}/factory-data/acme-api/.factory` : `${home()}/.factory`;
  }

  init(_props, cx) {
    this.view = new FileView("config");
    this.repo = new RepoScope(CLI);
    this.repo.start(cx);
    this.error = null;
    this.badges = {};
    this.checks = {};
    this.daemon = undefined; // undefined: not asked yet; null: the CLI didn't answer
    this.busy = null;
    this.loginWanted = true; // the box before install: Install passes it as --login
    this.at = 0; // the selected override
    // `factory config get V2_UI --json`: undefined until asked; `herdr-app check` draws it off.
    this.newUI = checking() ? { account: false, factory: null, repo: null } : undefined;
    this.newSidebar = checking() ? { account: false, factory: null, repo: null } : undefined;
    this.lead = undefined; // `factory config get ticket_lead --json`: the lead repo's ticket_lead block
    this.autoCreate = checking() ? { value: "read" } : undefined; // `factory config get scripts.auto_create --json`; null: no lead repo
    this.editors = undefined; // `factory config editors --json`; undefined until asked
    this.switchBusy = {};
    this.tab = "settings"; // settings | files | notes
    this.sec = "all"; // the Settings nav: all, or a section id
    this.query = "";
    this.schema = SETTINGS;
    this.vals = {}; // seg and radio rows with no backing config (only a schema that adds some has them)
    this.input = InputState.new({ placeholder: "Search settings" });
    this.input.on("change", (_e, cx) => { this.query = this.input.value(); cx.notify(); });
    this.handle = cx.focus_handle();
    this.checkBusy = false; // the factory check is out
    this.checkResult = null; // its answer: the check, or { error }
    this.detailsOpen = false;
    // Herdr's check runs apart from this view: repaint while it does, so the bar keeps up.
    cx.timer.every(1000, (cx) => {
      if (this.herdrWatch || updates()?.checking) { this.herdrWatch = Boolean(updates()?.checking); cx.notify(); }
    });
    if (!checking()) {
      this.refreshDaemon(cx);
      this.loadNewUI(cx);
      cx.timer.every(30000, (cx) => this.refreshDaemon(cx));
    }
    const wait = (ms) => new Promise((done) => cx.timer.after(ms, done));
    cx.spawn(async (cx) => {
      await this.list();
      cx.notify();
      if (checking()) return;
      for (;;) {
        this.validate(cx); // the schema check fills in after the files show
        // ~/.factory itself changes every tick (agents-live.json, each factory's status.json), so
        // watch the agents folder and look again every 15 s for the rest.
        const watch = this.error ? null : watchFolder(`${this.dir}/agents`);
        await Promise.race([watch?.catch(() => new Promise(() => {})) ?? new Promise(() => {}), wait(this.error ? 3000 : 15000)]);
        watch?.cancel?.();
        await wait(300); // one reload for a burst of saves
        await this.list();
        this.loadNewUI(cx); // config.yaml or the shown factory may have changed
        cx.notify();
      }
    });
  }

  factory(args) {
    return exec(CLI[0], [...CLI.slice(1), ...args], { timeout: 20000 });
  }

  // The CLI against the shown factory's FACTORY_HOME (cliCommand), as validate runs it; with
  // no factory shown, the CLI's own default.
  account(args) {
    const r = root();
    const { command, args: argv } = r ? cliCommand(CLI, r, args) : { command: CLI[0], args: [...CLI.slice(1), ...args] };
    return exec(command, argv, { timeout: 20000 });
  }

  loadNewUI(cx) {
    cx.spawn(async (cx) => {
      const one = async (key) => {
        const r = await this.account(["config", "get", key, "--json"]).catch(() => null);
        try { return r?.code === 0 ? JSON.parse(r.stdout.trim().split("\n").pop()) : null; } catch { return null; }
      };
      const [ui, sidebar] = await Promise.all([one("V2_UI"), one("V2_SIDEBAR")]);
      this.newUI = ui;
      this.newSidebar = sidebar;
      const ld = await this.account(["config", "get", "ticket_lead", "--json"]).catch(() => null);
      try { this.lead = ld?.code === 0 ? JSON.parse(ld.stdout.trim().split("\n").pop()) : null; } catch { this.lead = null; }
      const ac = await this.account(["config", "get", "scripts.auto_create", "--json"]).catch(() => null);
      try { this.autoCreate = ac?.code === 0 ? JSON.parse(ac.stdout.trim().split("\n").pop()) : null; } catch { this.autoCreate = null; }
      const ed = await this.account(["config", "editors", "--json"]).catch(() => null);
      try { this.editors = ed?.code === 0 ? JSON.parse(ed.stdout.trim().split("\n").pop()) : null; } catch { this.editors = null; }
      cx.notify();
    });
  }

  // A switch: `factory config set <key>`, which also rewrites every status.json, so every
  // page that reads it follows at once.
  setSwitch(key, on, cx) {
    if (this.switchBusy[key]) return;
    this.switchBusy[key] = true;
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await this.account(["config", "set", key, String(on)]).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code !== 0) notify({ title: `${key}: the change failed`, body: (r.stderr || r.stdout).trim(), level: "error" });
      this.switchBusy[key] = false;
      this.loadNewUI(cx);
    });
  }

  // The on/off pill a switch row ends with.
  pill(t, id, on, busy, click) {
    return h_flex().id(id).flex_none().w(40).h(22).p(3).items_center().rounded_full().cursor_pointer()
      .bg(!busy && on ? t.accent : t.border).when(on, (el) => el.justify_end())
      .on_click(click)
      .child(div().size(16).rounded_full().bg("#ffffff"));
  }

  refreshDaemon(cx) {
    cx.spawn(async (cx) => {
      const r = await this.factory(["service", "status", "--json"]).catch(() => null);
      try {
        this.daemon = r?.code === 0 ? JSON.parse(r.stdout) : null;
        this.daemonError = r ? r.stderr || r.stdout : "could not run";
      } catch {
        this.daemon = null;
        this.daemonError = `not JSON: ${r.stdout}`;
      }
      cx.notify();
    });
  }

  // action: install, start, restart, uninstall, logs, or "login on" / "login off" (the checkbox).
  act(action, cx) {
    if (action === "logs") return exec("open", [this.daemon.logs]);
    this.busy = action;
    cx.notify();
    cx.spawn(async (cx) => {
      const args = action === "install" ? ["install", "--login", this.loginWanted ? "on" : "off"] : action.split(" ");
      const r = await this.factory(["service", ...args]).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code !== 0) notify({ title: `Daemon ${action} failed`, body: (r.stderr || r.stdout).trim(), level: "error" });
      this.busy = null;
      this.refreshDaemon(cx);
    });
  }

  // One button, both checks: the CLI looks at the checkout the daemon runs from, Herdr does its
  // own look (app.check_updates) and the timer repaints as it goes.
  checkUpdates(cx) {
    if (this.checkBusy) return;
    this.checkBusy = true;
    this.checkResult = null;
    this.herdrError = null;
    this.herdrWatch = true;
    try { run("app.check_updates"); } catch (e) { this.herdrError = String(e); }
    cx.notify();
    cx.spawn(async (cx) => {
      const { command, args } = cliCommand(CLI, root(), ["update", "--check", "--json"]);
      const r = await exec(command, args, { timeout: 30000 }).catch((e) => ({ code: 1, stderr: String(e) }));
      this.checkBusy = false;
      this.checkResult = parseCheck(r);
      cx.notify();
    });
  }

  card(t, id) {
    return v_flex().id(id).flex_1().min_w_0().gap(12).px(18).py(16).rounded(12).bg(t.surface).border(1).border_color(t.border);
  }

  // A 8px state dot, the card headers'.
  dot(color) {
    return div().size(8).flex_none().rounded_full().bg(color);
  }

  button(t, id, label, click, kind = "plain") {
    const color = kind === "primary" ? t.accent : kind === "danger" ? t.ansi1 : t.foreground;
    return div().id(id).px(12).py(6).rounded(7).border(1).cursor_pointer().text_size(12.5)
      .border_color(kind === "plain" ? t.border : color).text_color(color)
      .when(kind === "plain", (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover)).on_click(click).child(label);
  }

  // The Daemon card: state and pid, Start at login, then the service's buttons for that state.
  daemonCard(t) {
    const green = (tone) => (tone === "done" ? t.ansi2 : t[tone]); // the running word and its dot are green
    const v = this.daemon === undefined ? { text: "Checking…", tone: "dim", actions: [] } : daemonView(this.daemon, this.daemonError);
    const LABEL = { install: "Install", start: "Start", restart: "Restart", uninstall: "Uninstall", logs: "Logs", "login on": "Turning on start at login", "login off": "Turning off start at login" };
    const kind = (a) => (a === "install" ? "primary" : a === "uninstall" ? "danger" : "plain");
    const button = (a) => this.button(t, `d-${a}`, LABEL[a], (_e, cx) => this.busy || this.act(a, cx), kind(a));
    const rest = v.actions.filter((a) => a !== "uninstall");
    // "Running · pid 123 · starts at login": the word in its tone, the pid on the right; the login part is the checkbox's.
    const parts = v.text.split(" · ");
    const pid = parts.find((p) => /^pid \d+/.test(p));
    const word = this.busy ? `${LABEL[this.busy]}…` : [parts[0], ...parts.slice(1).filter((p) => p !== pid && p !== "starts at login")].join(" · ");
    return this.card(t, "daemon")
      .child(h_flex().gap(8).items_center()
        .child(this.dot(green(v.tone)))
        .child(div().text_size(14).font_semibold().text_color(t.foreground).child("Daemon"))
        .child(div().min_w_0().truncate().text_size(12).text_color(this.busy ? t.muted : green(v.tone)).child(word))
        .child(div().flex_1())
        .when(Boolean(pid) && !this.busy, (el) => el.child(div().flex_none().font_family(mono()).text_size(12).text_color(t.dim).child(pid))))
      .when(v.atLogin != null || v.actions.includes("install"), (el) => {
        // Installed: the box is the service's setting, and a click changes it. Not yet: it's
        // what Install will do.
        const on = v.atLogin ?? this.loginWanted;
        const click = (_e, cx) => {
          if (this.busy) return;
          if (v.atLogin == null) { this.loginWanted = !this.loginWanted; cx.notify(); }
          else this.act(on ? "login off" : "login on", cx);
        };
        return el.child(h_flex().id("d-login").gap(8).items_center().cursor_pointer().text_color(t.foreground)
          .hover((s) => s.text_color(t.muted)).on_click(click)
          .child(div().size(16).rounded(4).border(1).border_color(on ? t.accent : t.dim).bg(on ? t.accent : t.surface)
            .flex().items_center().justify_center().text_size(11).text_color(t.background).child(on ? "✓" : ""))
          .child("Start at login"));
      })
      .child(h_flex().gap(8).children(rest.map(button)).child(div().flex_1()).children(v.actions.includes("uninstall") ? [button("uninstall")] : []));
  }

  // The Updates card: the factory's checkout and Herdr, one check for both, an Update factory
  // button (behind the same confirm as ever) when the checkout is behind, and Details: INSTALLED
  // and the commits it lacks.
  updatesCard(t) {
    const u = updates() ?? NO_UPDATES;
    const f = status()?.factory ?? null;
    const fs = factoryState({ f, result: this.checkResult, busy: this.checkBusy });
    const hs = herdrState(u);
    const busy = fs.busy || hs.checking;
    const tone = fs.error || this.herdrError || fs.behind > 0 ? "blocked" : "done"; // blocked is the attention amber
    const line = (name, id, state, bad) => h_flex().gap(6).items_baseline()
      .child(div().flex_none().text_color(t.muted).child(name))
      .child(div().flex_none().font_family(mono()).text_size(12).text_color(t.foreground).child(id ?? ""))
      .child(div().flex_1().min_w_0().truncate().text_right().text_color(bad ? t.blocked : state === "up to date" ? t.ansi2 : t.dim).child(state));
    const card = this.card(t, "updates")
      .child(h_flex().gap(8).items_center()
        .child(busy ? svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.muted).spin(900) : this.dot(t[tone]))
        .child(div().text_size(14).font_semibold().text_color(t.foreground).child("Updates"))
        .child(div().flex_1())
        .when(fs.behind > 0, (el) => el.child(this.button(t, "u-update", "Update factory", () => ask(UPDATE_ASK), "primary")))
        .child(busy ? div().text_size(12).text_color(t.dim).child("Checking…") : this.button(t, "u-check", checkLabel(fs, hs), (_e, cx) => this.checkUpdates(cx))))
      .child(v_flex().gap(6).flex_1()
        .child(line("Factory", fs.commit, fs.text, fs.error))
        .child(line("Herdr", hs.version, hs.text, false)))
      .child(div().id("u-details").text_size(12).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => { this.detailsOpen = !this.detailsOpen; cx.notify(); }).child(`Details ${this.detailsOpen ? "▾" : "▸"}`));
    if (!this.detailsOpen) return card;
    const kv = (label, text) => h_flex().gap(8).items_start()
      .child(div().w(74).flex_none().text_size(11.5).text_color(t.muted).child(label))
      .child(div().flex_1().min_w_0().truncate().text_size(11.5).text_color(t.foreground).child(text));
    const section = (title) => div().pt(6).pb(2).text_size(11).font_semibold().text_color(t.dim).child(title);
    const commits = behindCommits(this.checkResult);
    const notes = herdrNotes(u);
    return card.child(v_flex().id("updates-details").gap(2)
      .child(section("INSTALLED"))
      .children(installedRows(f, u).map(([label, text]) => kv(label, text)))
      .when(Boolean(this.herdrError), (el) => el.child(div().truncate().text_size(11.5).text_color(t.blocked).child(this.herdrError)))
      .when(notes.length > 0, (el) => el.child(section("HERDR")).children(notes.map((n) => div().truncate().text_size(11.5).text_color(t.muted).child(`• ${n}`))))
      .when(commits.length > 0, (el) => el.child(section("FACTORY IS BEHIND")).children(commits.map((c) => div().truncate().text_size(11.5).text_color(t.muted).child(c)))));
  }

  // Tuned settings (learn overrides): each next to the file's value; z undoes the selected one.
  overrides() {
    return status()?.overrides ?? [];
  }

  // The 11px pill: default, in use, needs restart, a note's status. `width` makes it a fixed, centered cell.
  chip(t, text, color, width = null) {
    return div().flex_none().px(9).py(1).rounded_full().border(1).border_color(color).text_size(11).text_color(color)
      .when(width != null, (el) => el.w(width).flex().justify_center()).child(text);
  }

  // One switch's state: whether config says, what to print beside the pill, and the click.
  // The switches here are config.yaml's V2_UI and V2_SIDEBAR and the lead repo's ticket_lead.enabled.
  switchState(key) {
    const lead = key === "ticket_lead.enabled";
    const v = { V2_UI: this.newUI, V2_SIDEBAR: this.newSidebar, "ticket_lead.enabled": this.lead }[key];
    const row = lead ? { on: v?.enabled === true, note: null } : newUIRow(v);
    const word = v === undefined ? "checking…" : v === null ? (lead ? "no lead repo" : "couldn't read config.yaml") : this.switchBusy[key] ? "saving…" : row.on ? "On" : "Off";
    const detail = lead && v ? `idle_minutes ${v.idle_minutes} · escalate ${v.escalate.join(", ")} · lead_cap ${Math.round(v.lead_cap * 100)}% · edit them in the repo's Files tab (⌘O)` : null;
    return { on: row.on, known: v != null, word, note: row.note, detail, flip: (cx) => this.setSwitch(key, lead ? (row.on ? "off" : "on") : !row.on, cx) };
  }

  // The Scripts row: `factory config set scripts.auto_create <mode>` writes the lead repo's factory.yaml.
  setAutoCreate(mode, cx) {
    if (this.switchBusy["scripts.auto_create"]) return;
    this.switchBusy["scripts.auto_create"] = true;
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await this.account(["config", "set", "scripts.auto_create", mode]).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code !== 0) notify({ title: "Auto-create scripts: the change failed", body: (r.stderr || r.stdout).trim(), level: "error" });
      this.switchBusy["scripts.auto_create"] = false;
      this.loadNewUI(cx);
    });
  }

  setDefaultEditor(name, cx) {
    cx.spawn(async (cx) => {
      const r = await this.account(["config", "editor", "default", name]).catch((x) => ({ code: 1, stderr: String(x) }));
      if (r.code !== 0) notify({ title: "Default IDE: the change failed", body: (r.stderr || r.stdout).trim(), level: "error" });
      this.loadNewUI(cx);
    });
  }

  // A radio / paths / seg row's options: the schema's own, or the ones the page loaded.
  optionsOf(row) {
    if (row.options) return row.options;
    if (row.key === "editors") return editorOptions(this.editors);
    if (row.key === "claude") return claudeOptions(status()?.claude);
    return [];
  }

  // The control a row ends with (switch, seg) or carries under its text (radio, paths).
  switchControl(t, row) {
    const s = this.switchState(row.key);
    const click = (_e, cx) => s.known && s.flip(cx);
    return h_flex().flex_none().gap(10).items_center()
      .child(div().text_size(12).text_color(t.muted).child(s.word))
      .child(this.pill(t, `${switchId(row.key)}-switch`, s.known && s.on, this.switchBusy[row.key], click));
  }

  segControl(t, row) {
    const backed = row.key === "scripts.auto_create";
    const at = backed ? this.autoCreate?.value : (this.vals[row.key] ?? row.options[0]);
    return h_flex().flex_none().p(2).rounded(8).bg(t.background).border(1).border_color(t.border)
      .children(row.options.map((o) => div().id(`${row.key}-${o}`).px(12).py(5).rounded(6).cursor_pointer().text_size(12.5)
        .when(o === at, (el) => el.bg(t.selected)).text_color(o === at ? t.foreground : t.muted)
        .on_click((_e, cx) => { if (backed) { if (this.autoCreate) this.setAutoCreate(o, cx); } else { this.vals[row.key] = o; cx.notify(); } }).child(o)));
  }

  // radio: click makes one the default. paths: read-only. Either way the `on` one gets a chip.
  optionList(t, row) {
    const radio = row.type === "radio";
    const opts = this.optionsOf(row);
    if (!opts.length) return div().pt(8).text_size(12).text_color(t.dim).child(radio ? "checking…" : "none found");
    const pick = (o) => (_e, cx) => (row.key === "editors" ? this.setDefaultEditor(o.value, cx) : (this.vals[row.key] = o.value, cx.notify()));
    return v_flex().mt(10).rounded(8).border(1).border_color(t.border).overflow_hidden()
      .children(opts.map((o, i) => h_flex().id(`${row.key}-${o.value ?? o.label}`).px(14).py(9).gap(12).items_center().bg(radio && o.on ? t.selected : t.surface)
        .when(i > 0, (el) => el.border_t(1).border_color(t.border))
        .when(radio, (el) => el.cursor_pointer().on_click(pick(o)))
        .when(radio, (el) => el.child(div().size(14).flex_none().rounded_full().border(o.on ? 4 : 1).border_color(o.on ? t.accent : t.dim)))
        .when(radio, (el) => el.child(div().w(70).flex_none().truncate().font_medium().text_color(t.foreground).child(o.label))
          .child(div().flex_1().min_w_0().truncate().font_family(mono()).text_size(12).text_color(t.muted).child(o.sub)))
        .when(!radio, (el) => el.child(div().flex_1().min_w_0().truncate().font_family(mono()).text_size(12.5).text_color(t.foreground).child(o.label)))
        .when(o.on, (el) => el.child(this.chip(t, radio ? "default" : "in use", radio ? t.accent : t.ansi2)))
        .when(!radio, (el) => el.child(div().flex_none().font_family(mono()).text_size(12).text_color(t.muted).child(o.sub)))));
  }

  settingRow(t, row, first) {
    const note = row.type === "switch" ? this.switchState(row.key) : null;
    return h_flex().id(switchId(row.key)).gap(16).items_center().pr(18).py(14).pl(row.child ? 38 : 18)
      .when(!first, (el) => el.border_t(1).border_color(t.border))
      .child(v_flex().flex_1().min_w_0().gap(2)
        .child(h_flex().gap(8).items_center()
          .child(div().font_medium().text_color(t.foreground).child(row.title))
          .child(div().font_family(mono()).text_size(11).text_color(t.dim).child(row.key))
          .when(Boolean(row.restart), (el) => el.child(this.chip(t, "needs restart", t.ansi3))))
        .child(div().text_size(12.5).text_color(t.muted).child(row.desc))
        .when(Boolean(note?.detail), (el) => el.child(div().text_size(11.5).text_color(t.dim).child(note.detail)))
        .when(Boolean(note?.note), (el) => el.child(div().id(`${switchId(row.key)}-note`).text_size(12).text_color(t.blocked).child(note.note)))
        .when(row.type === "radio" || row.type === "paths", (el) => el.child(this.optionList(t, row))))
      .when(row.type === "switch", (el) => el.child(this.switchControl(t, row)))
      .when(row.type === "seg", (el) => el.child(this.segControl(t, row)));
  }

  navButton(t, n) {
    const on = this.sec === n.id;
    return h_flex().id(`nav-${n.id}`).px(10).py(7).gap(8).items_center().rounded(8).cursor_pointer().text_size(13)
      .when(on, (el) => el.bg(t.selected)).text_color(on ? t.foreground : t.muted).hover((s) => s.bg(on ? t.selected : t.hover))
      .on_click((_e, cx) => { this.sec = n.id; cx.notify(); })
      .child(div().flex_1().min_w_0().truncate().child(n.title))
      .child(div().flex_none().text_size(11.5).text_color(t.dim).child(String(n.count)));
  }

  // The Settings tab: search and a section nav on the left, the schema's sections as cards on the right.
  settingsTab(t) {
    const q = this.query;
    const sections = visibleSections(this.schema, { sec: this.sec, query: q });
    const overrides = this.overrides();
    this.at = clamp(this.at, overrides.length);
    const tuned = overrides.length > 0 && this.sec === "all" && !q.trim();
    return h_flex().id("settings").flex_1().min_h(0).w_full().gap(28).items_start()
      .child(v_flex().w(190).flex_none().gap(2)
        .child(h_flex().id("search").px(10).py(8).mb(10).rounded(8).border(1).border_color(t.border).bg(t.surface)
          .child(Input.new(this.input).flex_1().text_size(13).text_color(t.foreground)))
        .children(navItems(this.schema, q).map((n) => this.navButton(t, n))))
      .child(v_flex().id("settings-rows").flex_1().min_w_0().h_full().min_h(0).gap(24).pb(8).overflow_y_scroll()
        .children(sections.map((s) => v_flex().id(`section-${s.id}`).flex_none().gap(8)
          .child(h_flex().gap(10).items_baseline()
            .child(div().font_semibold().text_size(15).text_color(t.foreground).child(s.title))
            .child(div().text_size(12).text_color(t.dim).child(s.hint)))
          .child(v_flex().rounded(12).bg(t.surface).border(1).border_color(t.border).overflow_hidden()
            .children(s.rows.map((r, i) => this.settingRow(t, r, i === 0))))
          .when(Boolean(s.foot), (el) => el.child(div().id("store-line").text_size(11.5).text_color(t.dim).child(s.foot)))))
        .when(tuned, (el) => el.child(this.overridesCard(t, overrides)))
        .when(sections.length === 0, (el) => el.child(div().p(24).text_center().text_color(t.muted).child("No setting matches that search."))));
  }

  // Requests for the maintainer (each comes back as a PR) and the notes agents left each other,
  // each with who asked whom: "from the learner to the maintainer".
  notesTab(t, notes) {
    return v_flex().id("pending").flex_1().min_h(0).rounded(12).bg(t.surface).border(1).border_color(t.border).overflow_y_scroll()
      .child(div().px(18).py(12).flex_none().text_size(12.5).text_color(t.muted).border_b(1).border_color(t.border).child("Notes agents and the maintainer queued for each other. Delivered ones are kept for the record."))
      .children(notes.map((a) => {
        const s = noteStatus(a);
        return h_flex().id(`note-${a.id}`).flex_none().gap(16).px(18).py(12).items_start().border_b(1).border_color(t.border)
          .child(div().w(64).flex_none().font_family(mono()).text_size(12).text_color(t.dim).child(`note ${a.id}`))
          .child(v_flex().flex_1().min_w_0().gap(3)
            .child(div().text_color(t.foreground).child(a.text))
            .child(div().text_size(11.5).text_color(t.muted).child(a.route)))
          .child(this.chip(t, s.text, s.open ? t.ansi3 : t.dim, 150));
      }))
      .when(notes.length === 0, (el) => el.child(div().p(24).text_color(t.muted).child("Nothing pending.")));
  }
  overridesCard(t, rows) {
    const focused = this.handle.is_focused();
    const show = (v) => (v == null ? "not set" : String(v));
    return v_flex().id("overrides").flex_none().p(8).gap(2).rounded(10).bg(t.surface).border(1).border_color(t.border)
      .track_focus(this.handle).on_mouse_down("left", () => this.handle.focus())
      .on_key_down((e, cx) => {
        const a = keyAction(e);
        if (a?.kind === "move") this.at = clamp(this.at + a.delta, rows.length);
        else if (a?.kind === "undo-override") act(a, rows[this.at]);
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(h_flex().px(8).pb(4).gap(10).text_size(11).text_color(t.dim)
        .child(div().flex_1().child("TUNED SETTINGS"))
        .child(div().child(focused ? "j/k select · z undo" : "click, then z to undo")))
      .children(rows.map((o, i) => h_flex().id(`o-${o.key}`).h(28).px(8).gap(12).items_center().rounded(6).cursor_pointer()
        .bg(focused && i === this.at ? t.selected : t.surface).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.at = i; this.handle.focus(); cx.notify(); })
        .child(div().w(250).flex_none().truncate().font_semibold().text_color(t.foreground).child(o.key))
        .child(div().w(150).flex_none().truncate().text_color(t.muted).child(`file: ${show(o.file)}`))
        .child(div().w(150).flex_none().truncate().text_color(t.accent).child(`override: ${show(o.value)}`))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(o.reason ?? ""))));
  }

  // ~/.factory's config: its top files, then agents/, skills/ and steps/ (only those listed).
  async list() {
    const top = await listFiles(this.dir, [".", "-maxdepth", "1"]);
    if (top == null) {
      this.error = `${this.dir}: not there yet (factory setup makes it)`;
      return this.view.show(this.dir, []);
    }
    this.error = null;
    const deep = (await listFiles(this.dir, ["agents", "skills", "steps"])) ?? [];
    const files = globalFiles([...top.filter((p) => GLOBAL_TOP.includes(p)), ...deep]);
    await this.view.show(this.dir, files);
    const checkout = checkoutOf(CLI);
    this.badges = await badgesFor(this.dir, files, (p) => globalPrecedence(p, { home: this.dir, checkout }), fileBadge);
  }

  // The daemon's schema check of the global files (factory validate's ~/.factory rows), per file:
  // path → errors (undefined while unknown). Only a live factory has a CLI to ask.
  validate(cx) {
    if (this.error || status()?.source !== "daemon") return;
    cx.spawn(async (cx) => {
      const { command, args } = cliCommand(CLI, root(), ["validate", "--json"]);
      const v = await exec(command, args, { timeout: 20000 }).catch(() => null);
      try {
        this.checks = Object.fromEntries(JSON.parse(v.stdout).filter((x) => x.path.startsWith("~/.factory/")).map((x) => [x.path.slice("~/.factory/".length), x.errors]));
      } catch { this.checks = {}; }
      cx.notify();
    });
  }

  // The scope shown: the one picked this session, else the repo's when a factory is shown.
  scope() {
    const picked = shared(SCOPE_KEY);
    if (picked === "global" || picked === "repo") return picked;
    return allOn() || !this.repo.shown() ? "global" : "repo";
  }

  // Global ~/.factory | <repo> .factory
  scopeSwitch(t, scope) {
    const r = this.repo.shown();
    const seg = (id, name, dir) => h_flex().id(`scope-${id}`).px(14).py(6).gap(8).items_baseline().rounded(8).cursor_pointer().text_size(13)
      .when(scope === id, (el) => el.bg(t.selected)).text_color(scope === id ? t.foreground : t.muted)
      .on_click((_e, cx) => { setShared(SCOPE_KEY, id); cx.notify(); })
      .child(name).child(div().font_family(mono()).text_size(11.5).text_color(scope === id ? t.accent : t.dim).child(dir));
    const line = schemaLine(this.repo.checks, scope === "repo" && !this.repo.error);
    return h_flex().id("scope-switch").flex_none().gap(14).items_center()
      .child(h_flex().p(3).rounded(10).bg(t.surface).border(1).border_color(t.border)
        .child(seg("global", "Global", "~/.factory"))
        .child(seg("repo", r ? r.slug.split("/").pop() : "This repo", ".factory")))
      .when(Boolean(line), (el) => el.child(div().id("schema-line").text_size(12).text_color(t[line.tone]).child(line.text)));
  }

  tabBar(t, id, tabs, current, pick) {
    return h_flex().id(id).flex_none().gap(4).border_b(1).border_color(t.border)
      .children(tabs.map(([tab, label, count]) => h_flex().id(`tab-${tab}`).px(14).py(9).gap(7).items_baseline().cursor_pointer().border_b(2).text_size(13.5)
        .border_color(current === tab ? t.accent : t.background).text_color(current === tab ? t.foreground : t.muted)
        .on_click((_e, cx) => { pick(tab); cx.notify(); })
        .child(label).when(count != null, (el) => el.child(div().text_size(11.5).text_color(t.dim).child(String(count))))));
  }

  // The global scope under the switch: the cards and tabs keep their height; the tab's content takes
  // what is left (min_h 0), so the file list and viewer never grow past the window and the other tabs
  // scroll inside it.
  globalBody(t) {
    const v = this.view;
    const sel = v.selected?.path;
    const notes = pendingNotes(status()?.asks);
    const tabs = [["settings", "Settings", null], ["files", "Files", v.files.length], ["notes", "Pending notes", notes.length]];
    const body = {
      settings: () => this.settingsTab(t),
      files: () => h_flex().flex_1().min_h(0).w_full().gap(8)
        .child(v.list(t, "~/.FACTORY", v.files.map((f) => badgedRow(v, t, f, this.badges[f.path], this.checks[f.path])),
          this.error ? div().px(8).text_color(t.blocked).child(this.error) : null))
        .child(v.pane(t, viewerLabels(t, this.badges[sel], this.checks[sel]), viewerDetail(t, this.badges[sel], this.checks[sel]))),
      notes: () => this.notesTab(t, notes),
    }[this.tab];
    return [
      h_flex().flex_none().gap(14).items_stretch().child(this.daemonCard(t)).child(this.updatesCard(t)),
      this.tabBar(t, "config-tabs", tabs, this.tab, (id) => { this.tab = id; }),
      body(),
    ];
  }

  repoBody(t) {
    if (allOn()) return [pickOne("Repo settings")];
    return [this.tabBar(t, "repo-tabs", this.repo.tabs(), this.repo.tab, (id) => { this.repo.tab = id; }), this.repo.body(t)];
  }

  render() {
    const t = theme();
    const scope = this.scope();
    this.repo.moved();
    // ⌘O (the header's) opens the selected file of whichever Files tab shows, and nothing elsewhere.
    setOpenTarget("config", scope === "global" ? (this.tab === "files" ? this.view.file : null) : (this.repo.tab === "files" && !allOn() ? this.repo.view.file : null));
    const r = this.repo.shown();
    const subtitle = scope === "global"
      ? "Global settings in ~/.factory, shared by every factory and repo. The maintainer makes every change; only the switches here are editable."
      : `${r ? `${r.slug}'s` : "This repo's"} own settings in .factory/. Local to this machine, never pushed. The maintainer makes every change.`;
    const request = maintainerAsk(scope === "repo" && r && !r.lead ? r.slug : null);
    return h_flex().size_full().min_h(0).justify_center()
      .child(v_flex().size_full().min_h(0).max_w(PAGE_MAX).px(32).pt(28).pb(24).gap(22).text_size(13)
        .child(h_flex().flex_none().gap(16).items_end()
          .child(v_flex().flex_1().min_w_0().gap(4)
            .child(div().text_size(24).font_semibold().text_color(t.foreground).child("Settings"))
            .child(div().text_color(t.muted).child(subtitle)))
          .child(div().id("ask-maintainer").flex_none().px(14).py(8).rounded(8).border(1).border_color(t.accent).text_color(t.accent).cursor_pointer()
            .hover((s) => s.bg(t.hover)).on_click(() => ask(request)).child("Ask maintainer")))
        .child(this.scopeSwitch(t, scope))
        .children(scope === "global" ? this.globalBody(t) : this.repoBody(t)));
  }
}
