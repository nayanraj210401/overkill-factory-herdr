import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, exec, run, updates, watchFolder, checking, notify, home, appHome } from "herdr";
import { daemonView, pendingNotes } from "./lib/model.js";
import { globalFiles, globalPrecedence, fileBadge, checkoutOf, maintainerAsk, newUIRow, GLOBAL_TOP } from "./lib/configfiles.js";
import { FileView, listFiles, badgesFor, badgedRow, viewerLabels, viewerDetail, maintainerLine } from "./lib/fileview.js";
import { cliCommand } from "./lib/actions.js";
import CLI from "./lib/cli.js"; // written by scripts/sync.sh
import { root, status, act, ask } from "./lib/store.js";
import { keyAction, clamp } from "./lib/keys.js";
import { NO_UPDATES, parseCheck, factoryState, herdrState, herdrNotes, summary, checkLabel, installedRows, behindCommits, UPDATE_ASK } from "./lib/updates.js";

// The Config page, the factory's global settings: the daemon's service controls, then the files in
// ~/.factory every repo shares (factory agents, skills, shared steps, the account's files), the
// selected one read-only, ⌘O to edit it in your own editor. Each repo's own .factory/ is on Repo config.
// The Updates bar under the daemon bar checks the factory and Herdr for updates (lib/updates.js).
// One setting is a switch here, not a file edit: New UI (V2_UI in config.yaml).
export default class FactoryConfig extends View {
  // ~/.factory. `herdr-app check` has none: it shows the sample repo's folder, so the list draws rows.
  get dir() {
    return checking() ? `${appHome()}/factory-data/acme-api/.factory` : `${home()}/.factory`;
  }

  init(_props, cx) {
    this.view = new FileView("config");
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
    this.editors = undefined; // `factory config editors --json`; undefined until asked
    this.switchBusy = {};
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
    return h_flex().id(id).flex_none().w(34).h(20).p(2).rounded_full().cursor_pointer()
      .bg(!busy && on ? t.accent : t.border).when(on, (el) => el.justify_end())
      .on_click(click)
      .child(div().size(16).rounded_full().bg(t.background));
  }

  // The New UI card and, nested under it, the New sidebar sub-section: its own switch
  // (V2_SIDEBAR), which turns the v2 sidebar on without touching the pages.
  newUICard(t) {
    const ui = this.newUI;
    const row = newUIRow(ui);
    const known = ui != null;
    const click = (_e, cx) => known && this.setSwitch("V2_UI", !row.on, cx);
    const state = ui === undefined ? "checking…" : ui === null ? "couldn't read config.yaml" : this.switchBusy.V2_UI ? "saving…" : row.on ? "On" : "Off";
    const side = this.newSidebar;
    const sideRow = newUIRow(side);
    const sideKnown = side != null;
    const sideClick = (_e, cx) => sideKnown && this.setSwitch("V2_SIDEBAR", !sideRow.on, cx);
    const sideState = side === undefined ? "checking…" : side === null ? "couldn't read config.yaml" : this.switchBusy.V2_SIDEBAR ? "saving…" : sideRow.on ? "On" : "Off";
    return v_flex().id("new-ui").flex_none().gap(6).px(14).py(8).rounded(10).bg(t.surface).border(1).border_color(t.border)
      .child(h_flex().gap(12).items_center()
        .child(v_flex().flex_1().min_w_0().gap(2)
          .child(h_flex().gap(8).items_baseline()
            .child(div().font_semibold().text_color(t.foreground).child("New UI"))
            .child(div().text_size(11).text_color(t.dim).child("V2_UI in ~/.factory/config.yaml")))
          .child(div().text_size(12).text_color(t.muted).child("The new Ticket, Blueprint and Chat pages. Off keeps the current pages."))
          .when(Boolean(row.note), (el) => el.child(div().id("new-ui-note").text_size(12).text_color(t.blocked).child(row.note))))
        .child(div().flex_none().text_size(12).text_color(row.on ? t.foreground : t.muted).child(state))
        .child(this.pill(t, "new-ui-switch", known && row.on, this.switchBusy.V2_UI, click)))
      .child(h_flex().id("new-sidebar").flex_none().gap(12).items_center().px(10).py(6).rounded(8).bg(t.background)
        .child(v_flex().flex_1().min_w_0().gap(1)
          .child(h_flex().gap(8).items_baseline()
            .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child("New sidebar"))
            .child(div().text_size(11).text_color(t.dim).child("V2_SIDEBAR")))
          .child(div().text_size(11.5).text_color(t.muted).child("The v2 sidebar: Working and Settled pinned to the bottom and foldable, stage bars, CI dots. Off keeps the current sidebar."))
          .when(Boolean(sideRow.note), (el) => el.child(div().id("new-sidebar-note").text_size(11.5).text_color(t.blocked).child(sideRow.note))))
        .child(div().flex_none().text_size(11.5).text_color(sideRow.on ? t.foreground : t.muted).child(sideState))
        .child(this.pill(t, "new-sidebar-switch", sideKnown && sideRow.on, this.switchBusy.V2_SIDEBAR, sideClick)));
  }

  // Ticket leads: the lead repo's factory.yaml ticket_lead.enabled, then a read-only Store line.
  leadCard(t) {
    const l = this.lead, known = l != null;
    const state = l === undefined ? "checking…" : l === null ? "no lead repo" : this.switchBusy["ticket_lead.enabled"] ? "saving…" : l.enabled ? "On" : "Off";
    const click = (_e, cx) => known && this.setSwitch("ticket_lead.enabled", l.enabled ? "off" : "on", cx);
    return v_flex().id("ticket-leads").flex_none().gap(6).px(14).py(8).rounded(10).bg(t.surface).border(1).border_color(t.border)
      .child(h_flex().gap(12).items_center()
        .child(v_flex().flex_1().min_w_0().gap(2)
          .child(h_flex().gap(8).items_baseline()
            .child(div().font_semibold().text_color(t.foreground).child("Ticket leads"))
            .child(div().text_size(11).text_color(t.dim).child("ticket_lead.enabled in the lead repo's .factory/factory.yaml")))
          .child(div().text_size(12).text_color(t.muted).child("A lead unsticks a ticket whose agent went idle. Off by default."))
          .when(known, (el) => el.child(div().text_size(11.5).text_color(t.dim).child(`idle_minutes ${l.idle_minutes} · escalate ${l.escalate.join(", ")} · lead_cap ${Math.round(l.lead_cap * 100)}% · edit them in Repo config (⌘O)`))))
        .child(div().flex_none().text_size(12).text_color(known && l.enabled ? t.foreground : t.muted).child(state))
        .child(this.pill(t, "ticket-lead-switch", known && l.enabled, this.switchBusy["ticket_lead.enabled"], click)))
      .child(div().id("store-line").text_size(11.5).text_color(t.dim).child("Store: SQLite (WAL), ~/.factory/<factory>/factory.db. There is no PostgreSQL backend; see docs/setup.md, Database."));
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

  daemonBar(t) {
    const v = this.daemon === undefined ? { text: "Checking…", tone: "dim", actions: [] } : daemonView(this.daemon, this.daemonError);
    const LABEL = { install: "Install", start: "Start", restart: "Restart", uninstall: "Uninstall", logs: "Logs", "login on": "Turning on start at login", "login off": "Turning off start at login" };
    return h_flex().id("daemon").h(40).flex_none().px(14).gap(10).items_center().rounded(10).bg(t.surface).border(1).border_color(t.border)
      .child(div().size(8).rounded_full().bg(t[v.tone]))
      .child(div().font_semibold().text_color(t.foreground).child("Daemon"))
      .child(div().flex_1().min_w_0().truncate().text_color(t.muted).child(this.busy ? `${LABEL[this.busy]}…` : v.text))
      .when(v.atLogin != null || v.actions.includes("install"), (el) => {
        // Installed: the box is the service's setting, and a click changes it. Not yet: it's
        // what Install will do.
        const on = v.atLogin ?? this.loginWanted;
        const click = (_e, cx) => {
          if (this.busy) return;
          if (v.atLogin == null) { this.loginWanted = !this.loginWanted; cx.notify(); }
          else this.act(on ? "login off" : "login on", cx);
        };
        return el.child(h_flex().id("d-login").gap(6).items_center().cursor_pointer().text_size(12).text_color(t.muted)
          .hover((s) => s.text_color(t.foreground)).on_click(click)
          .child(div().size(14).rounded(3).border(1).border_color(on ? t.accent : t.border).bg(on ? t.accent : t.surface)
            .flex().items_center().justify_center().text_size(10).text_color(t.background).child(on ? "✓" : ""))
          .child("Start at login"));
      })
      .children(v.actions.map((a) => div().id(`d-${a}`).px(10).py(3).rounded(6).border(1).cursor_pointer().text_size(12)
        .border_color(a === "install" ? t.accent : t.border).text_color(a === "install" ? t.accent : t.muted)
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.busy || this.act(a, cx)).child(LABEL[a])));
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

  barButton(t, id, label, click, primary) {
    return div().id(id).px(10).py(3).rounded(6).border(1).cursor_pointer().text_size(12)
      .border_color(primary ? t.accent : t.border).text_color(primary ? t.accent : t.muted)
      .hover((s) => s.bg(t.hover)).on_click(click).child(label);
  }

  // The Updates bar: the factory's checkout and Herdr, one check for both, and an Update factory
  // button (behind the same confirm as ever) when the checkout is behind. Details: INSTALLED and
  // the commits it lacks.
  updatesBar(t) {
    const u = updates() ?? NO_UPDATES;
    const f = status()?.factory ?? null;
    const fs = factoryState({ f, result: this.checkResult, busy: this.checkBusy });
    const hs = herdrState(u);
    const busy = fs.busy || hs.checking;
    const tone = fs.error || this.herdrError || fs.behind > 0 ? "blocked" : "done"; // blocked is the attention amber
    const bar = h_flex().id("updates").h(40).flex_none().px(14).gap(10).items_center().rounded(10).bg(t.surface).border(1).border_color(t.border)
      .child(busy ? svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.muted).spin(900) : div().size(8).rounded_full().bg(t[tone]))
      .child(div().font_semibold().text_color(t.foreground).child("Updates"))
      .child(div().flex_1().min_w_0().truncate().text_color(fs.error ? t.blocked : t.muted).child(summary(fs, hs)))
      .when(fs.behind > 0, (el) => el.child(this.barButton(t, "u-update", "Update factory", () => ask(UPDATE_ASK), true)))
      .child(busy ? div().text_size(12).text_color(t.dim).child("Checking…") : this.barButton(t, "u-check", checkLabel(fs, hs), (_e, cx) => this.checkUpdates(cx)))
      .child(this.barButton(t, "u-details", `${this.detailsOpen ? "▾" : "▸"} Details`, (_e, cx) => { this.detailsOpen = !this.detailsOpen; cx.notify(); }));
    if (!this.detailsOpen) return bar;
    const kv = (label, line) => h_flex().gap(8).items_start()
      .child(div().w(74).flex_none().text_size(11.5).text_color(t.muted).child(label))
      .child(div().flex_1().min_w_0().truncate().text_size(11.5).text_color(t.foreground).child(line));
    const section = (title) => div().pt(6).pb(2).text_size(11).font_semibold().text_color(t.dim).child(title);
    const commits = behindCommits(this.checkResult);
    const notes = herdrNotes(u);
    return v_flex().id("updates-wrap").flex_none().gap(8)
      .child(bar)
      .child(v_flex().id("updates-details").flex_none().px(14).py(8).gap(2).rounded(10).bg(t.surface).border(1).border_color(t.border)
        .child(section("INSTALLED"))
        .children(installedRows(f, u).map(([label, line]) => kv(label, line)))
        .when(Boolean(this.herdrError), (el) => el.child(div().truncate().text_size(11.5).text_color(t.blocked).child(this.herdrError)))
        .when(notes.length > 0, (el) => el.child(section("HERDR")).children(notes.map((n) => div().truncate().text_size(11.5).text_color(t.muted).child(`• ${n}`))))
        .when(commits.length > 0, (el) => el.child(section("FACTORY IS BEHIND")).children(commits.map((c) => div().truncate().text_size(11.5).text_color(t.muted).child(c)))));
  }

  // Tuned settings (learn overrides): each next to the file's value; z undoes the selected one.
  overrides() {
    return status()?.overrides ?? [];
  }

  // Requests for the maintainer (each comes back as a PR) and the notes agents left each other,
  // each with who asked whom: "from the learner to the maintainer".
  pendingCard(t, notes) {
    return v_flex().id("pending").flex_none().p(8).gap(2).rounded(10).bg(t.surface).border(1).border_color(t.border)
      .child(div().px(8).pb(4).text_size(11).text_color(t.dim).child("PENDING CHANGES"))
      .children(notes.map((a) => h_flex().h(26).px(8).gap(10).items_center()
        .child(div().w(56).flex_none().text_color(t.dim).child(`note ${a.id}`))
        .child(div().flex_1().min_w_0().truncate().text_color(t.foreground).child(a.text))
        .child(div().flex_none().text_size(12).text_color(t.dim).child(a.route))
        .child(div().flex_none().text_size(12).text_color(t.muted).child(a.ticket ? `about #${a.ticket}` : a.delivered ? "delivered" : "waiting"))));
  }

  // Config > Editors: the IDEs `factory open` and the Open in IDE menus use, each with its command;
  // a click makes one the default. Commands change with `factory config editor command <ide> <cmd>`.
  editorsCard(t) {
    const e = this.editors;
    if (!e) return null;
    const pick = (name) => (_e, cx) => cx.spawn(async (cx) => {
      const r = await this.account(["config", "editor", "default", name]).catch((x) => ({ code: 1, stderr: String(x) }));
      if (r.code !== 0) notify({ title: "Default IDE: the change failed", body: (r.stderr || r.stdout).trim(), level: "error" });
      this.loadNewUI(cx);
    });
    return v_flex().id("editors").flex_none().p(8).gap(2).rounded(10).bg(t.surface).border(1).border_color(t.border)
      .child(h_flex().px(8).pb(4).gap(8).child(div().text_size(11).text_color(t.dim).child("EDITORS"))
        .child(div().text_size(11).text_color(t.muted).child(`Open in IDE · click one to make it the default${e.default ? "" : " (none yet)"} · edit a command: factory config editor command <ide> <cmd>`)))
      .children(Object.entries(e.commands).map(([name, cmd]) => h_flex().id(`editor-${name}`).h(24).px(8).gap(10).items_center().cursor_pointer().on_click(pick(name))
        .child(div().w(14).flex_none().text_color(t.done).child(name === e.default ? "▸" : ""))
        .child(div().w(70).flex_none().text_color(name === e.default ? t.foreground : t.muted).child(name))
        .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(t.dim).child(cmd))));
  }

  // Which claude every factory session runs (claude.path in config.yaml, else the newest
  // found), and the others on this machine. Changing it goes through Overwatch like any config.
  claudeCard(t, c) {
    const why = c.why === "configured" ? "claude.path in config.yaml" : "the newest found";
    return v_flex().id("claude").flex_none().p(8).gap(2).rounded(10).bg(t.surface).border(1).border_color(t.border)
      .child(h_flex().px(8).pb(4).gap(8).child(div().text_size(11).text_color(t.dim).child("CLAUDE CODE"))
        .child(div().text_size(11).text_color(t.muted).child(`every session runs this one · ${why}${c.found.length > 1 ? " · ask Overwatch to use another" : ""}`)))
      .children(c.found.map((f) => h_flex().h(24).px(8).gap(10).items_center()
        .child(div().w(14).flex_none().text_color(t.done).child(f.path === c.path ? "▸" : ""))
        .child(div().flex_1().min_w_0().truncate().text_color(f.path === c.path ? t.foreground : t.muted).child(f.path))
        .child(div().flex_none().text_size(12).text_color(t.dim).child(f.version ?? "?"))));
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

  render() {
    const t = theme();
    const v = this.view;
    const sel = v.selected?.path;
    const overrides = this.overrides();
    this.at = clamp(this.at, overrides.length);
    const notes = pendingNotes(status()?.asks);
    const cards = [status()?.claude?.found?.length, notes.length, overrides.length].some(Boolean);
    // The cards scroll in their own capped area and the files row takes what's left (min_h 0), so
    // neither the file list nor the file view grows past the window. overflow_y_scroll, not
    // _scrollbar: the scrollbar kind fills its max_h (or a parent's height) instead of its
    // content, which left an empty band under a lone Claude card.
    return v_flex().size_full().min_h(0).gap(8).text_size(13).child(this.daemonBar(t)).child(this.updatesBar(t)).child(this.newUICard(t)).child(this.leadCard(t)).when(Boolean(this.editors), (c) => c.child(this.editorsCard(t)))
      .when(cards, (el) => el.child(v_flex().id("config-cards").flex_none().max_h(260).gap(8).overflow_y_scroll()
        .when(Boolean(status()?.claude?.found?.length), (c) => c.child(this.claudeCard(t, status().claude)))
        .when(notes.length > 0, (c) => c.child(this.pendingCard(t, notes)))
        .when(overrides.length > 0, (c) => c.child(this.overridesCard(t, overrides)))))
      .child(maintainerLine(t, "Global: ~/.factory, shared by every factory and repo. The maintainer makes every change here; apart from the New UI switch, this view is read-only.", () => ask(maintainerAsk())))
      .child(h_flex().flex_1().min_h(0).w_full().gap(8)
        .child(v.list(t, "~/.FACTORY", v.files.map((f) => badgedRow(v, t, f, this.badges[f.path], this.checks[f.path])),
          this.error ? div().px(8).text_color(t.blocked).child(this.error) : null))
        .child(v.pane(t, viewerLabels(t, this.badges[sel], this.checks[sel]), viewerDetail(t, this.badges[sel], this.checks[sel]))));
  }
}
