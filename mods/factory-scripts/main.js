import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, readTextFile, watchFolder, checking, run, notify } from "herdr";
import { validateScriptsPage, headerTiles, budgetView, autoCreateLine, libraryGroups, libraryOrder, detailView, candidateRows, candidateChips, CANDIDATES_NOTE, decisionRows, jobRows, SCRIPTER_NOTE, changeAsk, scriptKey } from "./lib/scripts.js";
import { parseDoc } from "./lib/combine.js";
import { root, ask, liveAgents } from "./lib/store.js";
import { STACK } from "./lib/pages.js";
import { keyAction } from "./lib/keys.js";
import SAMPLE from "./lib/sample-scripts.js"; // written by scripts/sync.sh from fixtures/

const TABS = ["Library", "Candidates", "Decisions", "Scripter"];
const SUBS = ["Overview", "Source", "Runs"];
const BAR = 64; // the 30-day chart's height

// Scripts: what the factory's scripts save, the scripts budget they are paid from, and one script at a time,
// from the daemon's scripts.json (docs/prototypes/scripts/index.html). Every button asks an agent in its terminal
// (a factory-ask dialog runs `factory ask ...`); the page never edits a script. Pure view logic: lib/scripts.js.
export default class FactoryScripts extends View {
  init(_props, cx) {
    this.doc = null;
    this.error = null;
    this.tab = "Library";
    this.sub = "Overview";
    this.cf = "open"; // the Candidates filter chip
    this.sel = null; // the selected script's key
    this.pageHandle = cx.focus_handle();
    cx.spawn(async (cx) => {
      for (;;) {
        const dir = root();
        if (checking()) this.doc = SAMPLE;
        else {
          ({ doc: this.doc, error: this.error } = parseDoc(await readTextFile(`${dir}/scripts.json`), validateScriptsPage, "scripts.json"));
          if (!this.doc && !this.error) this.error = "No scripts.json yet: the daemon writes it (factory run).";
        }
        cx.notify();
        if (checking()) return;
        const watch = watchFolder(dir);
        await Promise.race([watch.catch(() => new Promise(() => {})), new Promise((done) => cx.timer.after(5000, done))]);
        watch.cancel();
      }
    });
  }

  chip(t, id, label, on, click) {
    return div().id(id).px(14).py(4).rounded_full().border(1).cursor_pointer().border_color(on ? t.accent : t.border)
      .text_color(on ? t.accent : t.muted).hover((s) => s.bg(t.hover)).on_click(click).child(label);
  }

  button(t, id, label, key, click, primary = false) {
    return h_flex().id(id).px(10).py(4).gap(6).items_center().rounded(6).border(1).border_color(primary ? t.accent : t.border).cursor_pointer()
      .text_size(12).text_color(primary ? t.accent : t.muted).hover((s) => s.bg(t.hover)).on_click(click)
      .child(label).when(!!key, (el) => el.child(div().text_color(t.dim).child(key)));
  }

  card(t, title, aside, body) {
    return v_flex().min_w(0).p(16).gap(10).rounded(10).bg(t.surface).border(1).border_color(t.border)
      .child(h_flex().child(div().flex_1().font_semibold().text_color(t.foreground).child(title)).child(div().text_size(12).text_color(t.dim).child(aside ?? "")))
      .child(body);
  }

  tone(t, tone) { return tone === "good" ? t.done : tone === "warn" ? t.blocked : tone === "ask" ? t.accent : t.foreground; }

  tiles(t, tiles) {
    return h_flex().gap(10).flex_wrap().children(tiles.map((x) => v_flex().flex_1().min_w(120).p(14).gap(4).rounded(10).bg(t.surface).border(1).border_color(t.border)
      .child(div().text_color(t.muted).child(x.label))
      .child(div().text_size(24).font_semibold().whitespace_nowrap().text_color(this.tone(t, x.tone)).child(x.value))
      .child(div().text_size(12).text_color(t.dim).child(x.sub ?? ""))));
  }

  budget(t, b, auto) {
    if (!b) return this.card(t, "Scripts budget", null, div().text_color(t.muted).child("No scripts budget is set for this factory."));
    // One distinct colour per script (the top few), and one for "other".
    const colors = { accent: t.accent, done: t.ansi2, blocked: t.ansi3, working: t.ansi4, other: t.ansi8 };
    return v_flex().p(14).gap(8).rounded(10).bg(t.surface).border(1).border_color(t.border)
      .child(h_flex().child(div().flex_1().text_color(b.over ? t.blocked : t.foreground).child(`Scripts budget · ${b.title}`)).child(div().text_size(12).text_color(t.dim).child("budget.scripts")))
      .child(h_flex().h(8).rounded(4).bg(t.hover).overflow_hidden().children(b.segments.map((s) => div().h(8).w(`${(s.share * 100).toFixed(1)}%`).bg(colors[s.tone] ?? t.accent))))
      .child(h_flex().gap(16).flex_wrap().text_size(12).text_color(t.muted)
        .children(b.segments.map((s) => h_flex().gap(6).items_center().child(div().w(10).h(10).rounded(2).bg(colors[s.tone] ?? t.accent)).child(`${s.label} ${s.tokens >= 1000 ? `${Math.round(s.tokens / 1000)}k` : s.tokens}`)))
        .child(`${b.left} · ${b.resets}`))
      .child(div().text_size(12).text_color(t.dim).child("The scripts budget is spent by the scripter, which writes and fixes scripts; every token it uses is here. The learner spends it greedily on the scripts that save the most per token; when it runs out or the learner can't decide, it asks you through Overwatch."))
      .child(div().text_size(12).text_color(t.muted).child(autoCreateLine(auto)));
  }

  render() {
    const t = theme();
    const doc = this.doc;
    const lib = doc ? libraryGroups(doc.scripts) : [];
    const order = doc ? libraryOrder(doc.scripts) : [];
    if (!order.includes(this.sel)) this.sel = order[0] ?? null;
    const script = doc?.scripts.find((s) => scriptKey(s) === this.sel);
    const counts = { Library: doc ? doc.scripts.filter((s) => s.state !== "archived").length : "", Candidates: doc?.candidates.length ?? "", Decisions: doc?.decisions.length ?? "", Scripter: doc ? doc.jobs.filter((j) => ["queued", "running", "held"].includes(j.status)).length || "" : "" };
    const page = v_flex().id("root").track_focus(this.pageHandle).size_full().p(16).gap(12).text_size(13).bg(t.background).overflow_y_scroll()
      .on_mouse_down("left", () => { if (!this.pageHandle.is_focused()) this.pageHandle.focus(); })
      .on_key_down((e, cx) => {
        const digit = ["1", "2", "3", "4"].indexOf(e.key);
        const a = keyAction(e);
        const mod = e.modifiers ?? {};
        if (digit >= 0 && !mod.platform && !mod.control && !mod.alt) this.tab = TABS[digit];
        else if (this.tab === "Library" && a?.kind === "move" && order.length) { this.sel = order[Math.max(0, Math.min(order.length - 1, order.indexOf(this.sel) + a.delta))]; this.sub = "Overview"; }
        else if (this.tab === "Library" && a?.kind === "terminal" && script && script.state !== "archived") ask(changeAsk(script));
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(h_flex().gap(8).items_center().children(TABS.map((x, i) => this.chip(t, `tab-${x}`, `${x}${counts[x] !== "" ? ` ${counts[x]}` : ""}`, x === this.tab, (_e, cx) => { this.tab = x; this.pageHandle.focus(); cx.notify(); })))
        .child(div().flex_1()).child(div().text_size(12).text_color(t.dim).child("1–4 tabs · j/k select")));
    if (!doc) return page.child(div().text_color(t.muted).child(this.error ?? "Loading…"));
    page.child(this.tiles(t, headerTiles(doc.totals))).child(this.budget(t, budgetView(doc.budget), doc.auto_create));
    if (this.tab === "Candidates") return page.child(this.candidates(t, doc.candidates));
    if (this.tab === "Scripter") return page.child(this.scripter(t, jobRows(doc.jobs)));
    if (this.tab === "Decisions") return page.child(this.decisions(t, decisionRows(doc.decisions)));
    return page.child(h_flex().gap(12).items_start()
      .child(this.list(t, lib))
      .child(script ? this.detail(t, detailView(script)) : div().flex_1().text_color(t.muted).child("No scripts yet. The learner proposes one once a run of calls repeats across tickets.")));
  }

  list(t, groups) {
    return v_flex().w(280).flex_none().gap(8)
      .children(groups.map((g) => v_flex().gap(2)
        .child(h_flex().px(8).text_size(12).text_color(t.dim).child(div().flex_1().child(g.title)).child(String(g.rows.length)))
        .children(g.rows.map((r) => v_flex().id(`script-${r.key}`).px(8).py(6).gap(2).rounded(6).cursor_pointer()
          .bg(r.key === this.sel ? t.selected : t.background).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.sel = r.key; this.sub = "Overview"; this.pageHandle.focus(); cx.notify(); })
          .child(h_flex().child(div().flex_1().min_w(0).truncate().text_color(r.state === "archived" ? t.dim : t.foreground).child(r.name)).child(div().text_size(12).text_color(t.dim).child(r.runs)))
          .child(div().truncate().text_size(12).text_color(t.dim).child(r.sub))))))
      .child(div().px(8).text_size(12).text_color(t.dim).child("Scripts live in ~/.factory/scripts/ (all repos) and .factory/scripts/ (this repo, wins)."));
  }

  detail(t, d) {
    const mono = (el) => el.font_family(theme().typography?.mono ?? "Menlo");
    const head = v_flex().gap(8)
      .child(h_flex().gap(10).items_center().flex_wrap()
        .child(div().text_size(18).font_semibold().text_color(t.foreground).child(d.name))
        .child(div().text_size(12).text_color(d.state === "live" ? t.done : t.muted).child(d.stateLabel))
        .child(div().text_size(12).text_color(t.muted).child(d.effects))
        .child(div().text_size(12).text_color(t.dim).child(d.scope))
        .child(div().flex_1())
        .children(d.buttons.map((b) => this.button(t, `btn-${b.id}`, b.label, b.key, (_e, cx) => { ask(b.ask); cx.stop_propagation(); }, b.id === "live"))))
      .child(div().text_color(t.muted).child(d.description))
      .when(d.problems.length > 0, (el) => el.children(d.problems.map((p) => div().text_size(12).text_color(t.blocked).child(p))))
      .child(mono(div().px(10).py(6).rounded(6).bg(t.surface).border(1).border_color(t.border).text_size(12).text_color(t.foreground).child(`$ ${d.usage}`)))
      .child(h_flex().gap(8).children(SUBS.map((x) => this.chip(t, `sub-${x}`, x, x === this.sub, (_e, cx) => { this.sub = x; this.pageHandle.focus(); cx.notify(); }))));
    const body = this.sub === "Source" ? this.source(t, d, mono) : this.sub === "Runs" ? this.runs(t, d) : this.overview(t, d, mono);
    return v_flex().flex_1().min_w(0).gap(10).child(head).children(body);
  }

  overview(t, d, mono) {
    const call = (c) => h_flex().gap(8).text_size(12).child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(c.label)).child(div().flex_none().text_color(t.dim).child(c.kb));
    return [
      h_flex().gap(10).items_start()
        .child(this.card(t, "What it replaces", d.replaces.title, v_flex().gap(8)
          .child(v_flex().gap(4).children(d.replaces.calls.map(call)))
          .child(h_flex().gap(8).items_center().child(div().text_color(t.dim).child("→")).child(div().font_semibold().text_color(t.accent).child(d.replaces.one.name)).child(div().text_size(12).text_color(t.dim).child(d.replaces.one.kb)))
          .child(div().text_size(12).text_color(t.dim).child(d.replaces.summary))).flex_1())
        .child(this.card(t, "Last 30 days", null, v_flex().gap(10)
          .child(this.tiles(t, d.stats))
          .child(h_flex().h(BAR).gap(2).items_end().children(d.bars.map((b) => v_flex().flex_1().h(BAR).justify_end().gap(1)
            .when(b.missShare > 0, (el) => el.child(div().w_full().h(Math.max(1, Math.round(b.missShare * BAR))).rounded(2).bg(t.blocked).opacity(0.6)))
            .when(b.runsShare > 0, (el) => el.child(div().w_full().h(Math.max(1, Math.round(b.runsShare * BAR))).rounded(2).bg(t.accent))))))
          .child(h_flex().gap(14).text_size(12).text_color(t.dim)
            .child(h_flex().gap(6).items_center().child(div().w(10).h(10).rounded(2).bg(t.accent)).child("used the script"))
            .child(h_flex().gap(6).items_center().child(div().w(10).h(10).rounded(2).bg(t.blocked).opacity(0.6)).child("made the calls by hand instead")))
          .child(div().text_size(12).text_color(t.muted).child(d.adoption.text))
          .child(h_flex().h(6).rounded(3).bg(t.hover).overflow_hidden().child(div().h(6).w(`${((d.adoption.value ?? 0) * 100).toFixed(0)}%`).bg(t.done)))).flex_1()),
      h_flex().gap(10).items_start()
        .child(this.card(t, "Function", null, d.fn
          ? v_flex().gap(6)
            .child(mono(div().text_size(12).text_color(t.accent).child(d.fn.signature)))
            .children(d.fn.params.map((p) => h_flex().gap(8).text_size(12).child(mono(div().w(110).flex_none().text_color(t.foreground).child(p.name))).child(div().flex_1().min_w(0).text_color(t.muted).child(p.meaning))))
            .when(d.fn.none, (el) => el.child(div().text_size(12).text_color(t.dim).child("No parameters.")))
          : div().text_color(t.dim).child("No params or output in its header.")).flex_1())
        .child(this.card(t, "Cost", "paid from budget.scripts", v_flex().gap(4)
          .children(d.cost.lines.map((l) => div().text_color(t.muted).child(l)))
          .when(Boolean(d.cost.empty), (el) => el.child(div().text_color(t.dim).child(d.cost.empty)))
          .when(Boolean(d.cost.total), (el) => el.child(div().font_semibold().text_color(t.foreground).child(d.cost.total)))
          .when(Boolean(d.cost.payback), (el) => el.child(div().text_size(12).text_color(t.dim).child(d.cost.payback)))).flex_1()),
      this.card(t, "In the agent's brief", d.briefNote || null, d.brief.length ? mono(v_flex().gap(2).text_size(12).text_color(t.muted).children(d.brief.map((l) => div().child(l)))) : div().text_color(t.dim).child(d.briefNote)),
      this.card(t, "History", null, d.history.length ? v_flex().gap(4).children(d.history.map((h) => h_flex().gap(12).text_size(12)
        .child(div().w(80).flex_none().text_color(t.dim).child(h.at)).child(div().flex_1().min_w(0).text_color(t.muted).child(h.text)))) : div().text_color(t.dim).child("Nothing recorded yet.")),
    ];
  }

  source(t, d, mono) {
    return [this.card(t, "Source", d.sourceNote || null, mono(v_flex().gap(0).text_size(12).text_color(t.muted).children(d.source.split("\n").map((l) => div().child(l || " ")))))
      , div().text_size(12).text_color(t.dim).child("Every script is one executable file with its header in comments. factory validate checks it. You change a script by asking the maintainer (e).")];
  }

  runs(t, d) {
    const cols = [["Ticket", 70], ["Agent", 110], ["When", 90], ["Time", 70], ["Output", 90]];
    const cell = (w, text, color) => (w ? div().w(w).flex_none() : div().flex_1().min_w(0).truncate()).text_size(12).text_color(color).child(text);
    return [this.card(t, "Recent runs", `factory script runs ${d.name}`, d.runsRows.length
      ? v_flex().gap(4)
        .child(h_flex().gap(8).pb(4).border_b(1).border_color(t.border).children(cols.map(([n, w]) => cell(w, n, t.dim))).child(cell(0, "Result", t.dim)))
        .children(d.runsRows.map((r) => h_flex().gap(8).children([r.ticket, r.agent, r.when, r.time, r.output].map((x, i) => cell(cols[i][1], x, t.muted))).child(cell(0, r.result, r.bad ? t.blocked : t.muted))))
      : div().text_color(t.dim).child("No runs recorded."))];
  }

  // Open learner / Open maintainer: that agent's live terminal over the page.
  openAgent(agent) {
    const live = liveAgents().find((a) => a.agent === agent && a.terminal);
    if (live) run("terminal.peek", { terminal: live.terminal });
    else notify({ title: `The ${agent} has no live terminal`, level: "info", timeout: 2500 });
  }

  candidates(t, list) {
    const mono = (el) => el.font_family(theme().typography?.mono ?? "Menlo");
    const rows = candidateRows(list, this.cf);
    const pill = (c) => div().px(8).rounded_full().border(1).text_size(11).whitespace_nowrap().border_color(c.state === "dismissed" ? t.dim : c.state === "new" ? t.accent : t.blocked).text_color(c.state === "dismissed" ? t.dim : c.state === "new" ? t.accent : t.blocked).child(c.stateLabel);
    const card = (c) => h_flex().gap(14).items_start().p(14).rounded(10).bg(t.surface).border(1).border_color(t.border)
      .child(v_flex().flex_1().min_w(0).gap(6)
        .child(div().font_semibold().text_color(t.foreground).child(c.intent))
        .child(h_flex().flex_wrap().items_center().text_size(12).text_color(t.muted)
          .child(mono(h_flex().items_center()
            .child(div().text_color(t.accent).child(c.name)).child("(")
            .children(c.params.flatMap((p, i) => [...(i ? [div().child(", ")] : []), div().id(`cand-${c.id}-p-${p.name}`).text_color(t.foreground).tooltip(p.tip || p.name).child(p.name)]))
            .child(")")))
          .when(Boolean(c.output), (el) => el.child(div().px(6).text_color(t.dim).child("→")).child(div().text_color(t.foreground).child(c.output))))
        .when(Boolean(c.example), (el) => el.child(v_flex().gap(2).child(div().text_size(11).text_color(t.dim).child(c.example.head))
          .children(c.example.commands.map((x, i) => mono(div().id(`cand-${c.id}-x-${i}`).truncate().text_size(12).text_color(t.muted).tooltip(x).child(x))))))
        .when(Boolean(c.note || c.request), (el) => el.child(div().text_size(12).text_color(t.muted).child([c.request, c.note].filter(Boolean).join(" · ")))))
      .child(v_flex().w(250).flex_none().gap(6).items_start().text_size(12).text_color(t.muted)
        .child(pill(c)).child(c.tickets).child(c.kept)
        .child(h_flex().gap(5).flex_wrap().items_center().child("found by").children(c.foundBy.map((f) => div().id(`cand-${c.id}-f-${f.key}`).px(6).rounded(4).bg(t.hover).text_color(t.foreground).tooltip(f.tip).child(f.label))))
        .child(h_flex().gap(6).flex_wrap().children(c.buttons.map((b) => this.button(t, `cand-${c.id}-${b.id}`, b.label, null, (_e, cx) => { if (b.open) this.openAgent(b.open); else ask(b.ask); cx.stop_propagation(); }, !!b.primary)))));
    return v_flex().gap(10)
      .child(div().text_size(12).text_color(t.dim).child(CANDIDATES_NOTE))
      .child(h_flex().gap(8).children(candidateChips(list).map((c) => this.chip(t, `cf-${c.key}`, `${c.label} ${c.count}`, c.key === this.cf, (_e, cx) => { this.cf = c.key; this.pageHandle.focus(); cx.notify(); }))))
      .children(rows.length ? rows.map(card) : [div().text_color(t.muted).child(this.cf === "open" ? "Nothing repeated is waiting for a script." : "Nothing here.")]);
  }

  scripter(t, rows) {
    const color = (tone) => (tone === "good" ? t.done : tone === "warn" ? t.blocked : tone === "ask" ? t.accent : t.foreground);
    return v_flex().gap(10)
      .child(div().text_size(12).text_color(t.dim).child(SCRIPTER_NOTE))
      .child(this.card(t, "Scripter jobs", rows.length ? `${rows.length}` : null, rows.length ? v_flex().gap(10).children(rows.map((r) => h_flex().gap(12).items_start()
        .child(div().w(70).flex_none().font_semibold().text_color(color(r.tone)).child(r.status))
        .child(div().w(50).flex_none().text_color(t.muted).child(r.kind))
        .child(div().w(140).flex_none().truncate().text_color(t.foreground).child(r.name))
        .child(v_flex().flex_1().min_w(0).gap(2).child(div().text_size(12).text_color(t.dim).child(`${r.spend}${r.when ? ` · ${r.when}` : ""}`)).when(Boolean(r.line), (el) => el.child(div().text_color(r.status === "failed" ? t.blocked : t.muted).child(r.line))))
        .child(h_flex().gap(6).flex_none().children(r.buttons.map((b) => this.button(t, `job-${r.id}-${b.id}`, b.label, null, (_e, cx) => { ask(b.ask); cx.stop_propagation(); }, b.id === "run"))))))
        : div().text_color(t.muted).child("The scripter has no jobs. The learner queues one when it decides to build or fix a script.")));
  }

  decisions(t, rows) {
    return this.card(t, "Learner decisions", rows.length ? `${rows.length}` : null, rows.length ? v_flex().gap(10).children(rows.map((r, i) => h_flex().gap(12).items_start()
      .child(div().w(80).flex_none().font_semibold().text_color(this.tone(t, r.tone)).child(r.verdict))
      .child(div().w(140).flex_none().truncate().text_color(t.foreground).child(r.script))
      .child(v_flex().flex_1().min_w(0).gap(2).child(div().text_color(t.muted).child(r.why)).when(Boolean(r.happened), (el) => el.child(div().text_size(12).text_color(t.dim).child(r.happened))))
      .child(div().w(70).flex_none().text_size(12).text_color(t.dim).child(r.when))
      .when(r.overwatch, (el) => el.child(this.button(t, `ow-${i}`, "Open Overwatch", null, (_e, cx) => { run("layout.select", { stack: STACK, child: "overwatch" }); cx.stop_propagation(); }, true)))))
      : div().text_color(t.muted).child("The learner hasn't judged a script yet."));
  }
}
