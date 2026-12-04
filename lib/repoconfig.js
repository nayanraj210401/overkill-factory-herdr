import { div } from "gpui-kit";
import { h_flex, v_flex, Editor } from "gpui-base";
import { exec, watchFolder, checking, appHome, home, readTextFile, settings } from "herdr";
import { configFiles } from "./model.js";
import { repoChoices, leadOf, repoPrecedence, fileBadge, checkoutOf, repoGroups } from "./configfiles.js";
import { FileView, listFiles, badgesFor, viewerLabels, viewerDetail, openFile } from "./fileview.js";
import { parseYaml, overviewCards } from "./factoryyaml.js";
import { factories, status, root, repoFilter } from "./store.js";

// `herdr-app check` has no factory index: the sample repo (its .factory/ is installed beside the
// sample status.json) and a second repo with none, so both the list and the empty state draw.
const CHECK_REPOS = () => [{ slug: "acme/api", path: `${appHome()}/factory-data/acme-api`, lead: true }, { slug: "acme/web", path: "/sample/acme-web", lead: false }];

// The file names and values draw in the app's monospace font, as the prototype does.
const mono = (el) => { const f = settings().font_family; return f ? el.font_family(f) : el; };

// The repo scope of the Settings page (factory-config hosts it beside the global scope): one repo of
// the shown factory at a time (the sidebar's repo filter, else the lead), its own .factory/. An
// Overview of cards read from its factory.yaml, and Files: the folder grouped, the selected file
// read-only with its schema check. lib/configfiles.js mirrors the daemon's lookups for the tags.
export class RepoScope {
  constructor(cli) {
    this.cli = cli;
    this.view = new FileView("repo-config");
    this.listed = null; // the path of the repo listed last
    this.error = null;
    this.badges = {};
    this.checks = {};
    this.doc = {}; // factory.yaml, parsed
    this.poke = null;
    this.tab = "overview"; // overview | files
    this.onlyDiff = false;
  }

  start(cx) {
    const wait = (ms) => new Promise((done) => cx.timer.after(ms, done));
    cx.spawn(async (cx) => {
      await this.list();
      cx.notify();
      if (checking()) return;
      for (;;) {
        this.validate(cx); // the schema check fills in after the files show
        // A repo without .factory/ has nothing to watch: look again soon. A switch pokes the loop.
        const watch = this.error ? null : watchFolder(this.dir);
        const poked = new Promise((done) => { this.poke = done; });
        this.moved();
        await Promise.race([watch?.catch(() => new Promise(() => {})) ?? new Promise(() => {}), poked, wait(this.error ? 3000 : 30000)]);
        watch?.cancel?.();
        this.poke = null; // a pick from here on reloads by itself
        await wait(300); // one reload for a burst of saves
        await this.list();
        cx.notify();
      }
    });
  }

  repos() {
    return checking() ? CHECK_REPOS() : repoChoices(factories(), status(), root());
  }

  // The shown repo: the sidebar's repo filter, while the factory still has it, else the lead.
  shown() {
    const list = this.repos();
    const slug = repoFilter();
    return list.find((r) => r.slug === slug) ?? list[0] ?? null;
  }

  // The filter moved to another repo since the last listing: show that one's files.
  moved() {
    if (this.shown()?.path === this.listed) return;
    this.checks = {};
    this.badges = {};
    this.poke?.();
  }

  get dir() {
    const r = this.shown();
    return r ? `${r.path}/.factory` : null;
  }

  async list() {
    const r = this.shown();
    const dir = this.dir;
    this.listed = r?.path ?? null;
    const paths = dir ? await listFiles(dir) : null;
    if (paths == null) {
      this.error = r ? `${r.slug} has no .factory/ folder` : "No factory is shown";
      this.badges = {};
      this.doc = {};
      return this.view.show(dir, []);
    }
    this.error = null;
    const files = configFiles(paths);
    this.doc = parseYaml(await readTextFile(`${dir}/factory.yaml`));
    await this.view.show(dir, files);
    const lead = leadOf(this.repos());
    const o = { home: `${home()}/.factory`, checkout: checkoutOf(this.cli), lead: r.lead ? null : lead };
    this.badges = await badgesFor(dir, files, (p) => repoPrecedence(p, o), fileBadge);
  }

  // The daemon's schema check of this .factory/, per file: path → errors (undefined while unknown).
  validate(cx) {
    if (this.error) return;
    const dir = this.dir;
    cx.spawn(async (cx) => {
      const v = await exec(this.cli[0], [...this.cli.slice(1), "validate", dir, "--json"], { timeout: 20000 }).catch(() => null);
      if (dir !== this.dir) return;
      try { this.checks = Object.fromEntries(JSON.parse(v.stdout).map((x) => [x.path, x.errors])); } catch { this.checks = {}; }
      cx.notify();
    });
  }

  // The Files tab with factory.yaml selected: where each Overview card's link goes.
  openYaml(cx) {
    this.tab = "files";
    const f = this.view.files.find((x) => x.path === "factory.yaml");
    if (f) cx.spawn(async (cx) => { await this.view.select(f); cx.notify(); });
    else cx.notify();
  }

  empty(t, r) {
    return v_flex().id("no-factory").flex_1().min_h(0).items_center().justify_center().gap(6).rounded(10).bg(t.surface).border(1).border_color(t.border)
      .child(div().text_size(15).font_semibold().text_color(t.foreground).child(this.error))
      .child(div().text_color(t.muted).child(r && !r.lead
        ? "Its tickets run the lead repo's agents and skills. A repo agent of its own goes in .factory/agents/ here."
        : "Factory setup writes one into the lead repo."))
      .child(div().text_size(12).text_color(t.dim).child("Ask the maintainer to add one; it edits .factory/ in place."));
  }

  // Overview: the cards, three to a row, each row as tall as its tallest card.
  overview(t) {
    const cards = overviewCards(this.doc);
    const card = (c) => v_flex().id(`card-${c.key}`).flex_1().min_w_0().gap(10).px(16).py(14).rounded(12).bg(t.surface).border(1).border_color(t.border)
      .child(h_flex().items_center()
        .child(div().flex_1().text_size(13.5).font_semibold().text_color(t.foreground).child(c.title))
        .child(div().id(`open-${c.key}`).flex_none().text_size(11.5).text_color(t.accent).cursor_pointer().hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => this.openYaml(cx)).child(`${c.key} ↗`)))
      .children(c.rows.map((r) => h_flex().gap(10).justify_between().text_size(12.5)
        .child(div().flex_none().text_color(t.muted).child(r.k))
        .child(mono(div().min_w_0().text_right().text_size(12).text_color(r.v === "-" ? t.dim : t.foreground).child(r.v)))));
    const rows = [];
    for (let i = 0; i < cards.length; i += 3) rows.push(cards.slice(i, i + 3));
    // A short last row keeps the three-column widths: empty cells fill it.
    const cells = (r) => [...r.map(card), ...Array.from({ length: 3 - r.length }, () => div().flex_1().min_w_0())];
    return v_flex().id("overview").flex_1().min_h(0).gap(14).pb(24).overflow_y_scroll()
      .children(rows.map((r) => h_flex().flex_none().gap(14).items_stretch().children(cells(r))));
  }

  // The tag at the end of a file row: a quiet "global", or a chip for a difference.
  tagPill(t, tag) {
    if (!tag.label) return null;
    if (tag.kind === "global") return div().flex_none().text_size(11).text_color(t.dim).child(tag.label);
    const fg = tag.kind === "overrides" ? t.accent : tag.kind === "edited" ? t.warning : t.blocked;
    return div().flex_none().px(8).rounded(99).border(1).border_color(fg).text_size(11).text_color(fg).child(tag.label);
  }

  // One file row of the grouped list: the name in mono, then its tag and schema mark.
  fileRow(t, f, group) {
    // Under a folder's header the folder is not repeated; OTHER keeps the whole path.
    const name = group === "SETTINGS" || group === "OTHER" ? f.path : f.path.replace(/^[^/]+\//, "");
    const errors = this.checks[f.path];
    const mark = errors ? div().flex_none().text_size(11).text_color(errors.length ? t.blocked : t.done).child(errors.length ? `✗ ${errors.length}` : "✓") : null;
    const tag = this.tagPill(t, f.tag);
    const on = f.path === this.view.selected?.path;
    return h_flex().id(`f-${f.path}`).flex_none().gap(8).items_center().px(10).py(7).rounded(8).cursor_pointer()
      .bg(on ? t.selected : t.surface).text_color(t.foreground).hover((s) => s.bg(t.hover))
      // select awaits the file; this click's cx is gone by then, so a spawned task repaints.
      .on_click((_e, cx) => cx.spawn(async (cx) => { await this.view.select(f); cx.notify(); }))
      .child(mono(div().flex_1().min_w_0().truncate().text_size(12.5).child(name)))
      .children([tag, mark].filter(Boolean));
  }

  files(t) {
    const v = this.view;
    const sel = v.selected?.path;
    const on = this.onlyDiff;
    const box = h_flex().id("only-diff").flex_none().gap(8).items_center().px(16).py(12).border_b(1).border_color(t.border).text_size(12.5).text_color(t.foreground).cursor_pointer()
      .on_click((_e, cx) => { this.onlyDiff = !this.onlyDiff; cx.notify(); })
      .child(div().size(14).rounded(3).border(1).border_color(on ? t.accent : t.dim).bg(on ? t.accent : t.surface)
        .flex().items_center().justify_center().text_size(10).text_color(t.background).child(on ? "✓" : ""))
      .child("Only files that differ");
    const groups = repoGroups(v.files, this.badges, on);
    const rows = groups.flatMap((g) => [
      div().id(`group-${g.name}`).flex_none().px(8).pt(12).pb(4).text_size(10.5).text_color(t.dim).child(g.name),
      ...g.files.map((f) => this.fileRow(t, f, g.name)),
    ]);
    const foot = on && !groups.length ? div().px(8).pt(8).text_size(12).text_color(t.dim).child("Every file follows the global example.") : null;
    const list = v_flex().id(`${v.page}-files`).w(300).flex_none().h_full().min_h(0).border_r(1).border_color(t.border)
      .child(box)
      .child(v_flex().flex_1().min_h(0).px(8).py(6).overflow_y_scrollbar().children(rows).children(foot ? [foot] : []));
    const labels = viewerLabels(t, this.badges[sel], this.checks[sel]);
    const detail = viewerDetail(t, this.badges[sel], this.checks[sel]);
    const pane = v_flex().flex_1().min_w(0).min_h(0).h_full()
      .child(h_flex().flex_none().gap(10).px(16).py(12).items_center().border_b(1).border_color(t.border)
        .child(mono(div().flex_1().min_w_0().font_semibold().text_color(t.foreground).truncate().child(v.selected?.path ?? "No file")))
        .children(labels)
        .child(div().id(`${v.page}-open`).flex_none().px(12).py(5).rounded(7).border(1).border_color(t.border).bg(t.raised).text_size(12.5).text_color(t.foreground).cursor_pointer()
          .hover((s) => s.bg(t.hover)).on_click(() => openFile(v.file)).child("Open in editor ⌘O")))
      .children(detail ? [detail] : [])
      .child(div().flex_1().min_h(0).py(8).when(Boolean(v.editor), (el) => el.child(Editor.new(v.editor).size_full())));
    return h_flex().flex_1().min_h(0).w_full().rounded(12).bg(t.surface).border(1).border_color(t.border).overflow_hidden().child(list).child(pane);
  }

  tabs() {
    return [["overview", "Overview", null], ["files", "Files", this.view.files.length]];
  }

  body(t) {
    if (this.error) return this.empty(t, this.shown());
    return this.tab === "files" ? this.files(t) : this.overview(t);
  }
}
