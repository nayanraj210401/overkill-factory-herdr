// A file of a ticket, in a window over the factory (lib/store.js showFile opens it with props
// { id, title, root, path, overlay }). Left: "Files in this ticket" (what it changed, plus brief.md
// and digest.md when the ticket folder has them). Right: Rendered / Changes / Source. Markdown opens
// Rendered, code opens Changes. Factory-written files are read-only. Esc closes.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list } from "gpui-base";
import { exec, props, closeOverlay, theme, checking, readTextFile } from "herdr";
import { cliCommand } from "./lib/actions.js";
import { parseDiff } from "./lib/diff.js";
import { fileList, defaultTab, tabsFor, readOnly, fileRows, renderMarkdown, TICKET_FILES } from "./lib/filepopup.js";
import CLI from "./lib/cli.js"; // written by scripts/sync.sh

const TABS = { rendered: "Rendered", changes: "Changes", source: "Source" };
const SOURCE_CAP = 5000;

export default class FactoryFile extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.diff = parseDiff("");
    this.present = [];
    this.loading = true;
    this.error = null;
    this.path = p.path ?? null;
    this.tab = null; // null: the file's default
    this.texts = {}; // path → { text } | { note } | { busy }
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.load(cx);
  }

  cli(args) {
    const p = props() ?? {};
    const { command, args: a } = cliCommand(CLI, p.root, args);
    return exec(command, a, { timeout: 30000 }).catch((e) => ({ code: 1, stderr: String(e) }));
  }

  load(cx) {
    const p = props() ?? {};
    if (checking() || p.root == null) { this.loading = false; return; }
    this.loading = true;
    cx.spawn(async (cx) => {
      this.present = [];
      for (const name of TICKET_FILES) if ((await readTextFile(`${p.root}/tickets/${p.id}/${name}`).catch(() => null)) != null) this.present.push(name);
      const r = await this.cli(["diff", String(p.id)]);
      this.loading = false;
      if (r.code === 0) { this.diff = parseDiff(r.stdout, 20000); this.error = null; }
      else this.error = (r.stderr || r.stdout || "").replace(/^factory: /, "").trim();
      this.texts = {};
      cx.notify();
    });
  }

  entries() { return fileList(this.diff.files, this.present); }

  // The shown file's text: a ticket-folder file is read from disk, a repo file through `factory file`.
  need(entry, cx) {
    const p = props() ?? {};
    if (!entry || this.texts[entry.path] || checking() || p.root == null) return;
    this.texts[entry.path] = { busy: true };
    cx.spawn(async (cx) => {
      if (entry.source === "ticket") {
        const text = await readTextFile(`${p.root}/tickets/${p.id}/${entry.path}`).catch(() => null);
        this.texts[entry.path] = text == null ? { note: `${entry.path} isn't there.` } : { text };
      } else {
        const r = await this.cli(["file", String(p.id), entry.path, "--json"]);
        let j = null;
        try { j = r.code === 0 ? JSON.parse(r.stdout) : null; } catch {}
        this.texts[entry.path] = j ? { text: j.text, note: j.note } : { note: (r.stderr || r.stdout || "no answer").replace(/^factory: /, "").trim() };
      }
      cx.notify();
    });
  }

  span(s, t, mono) {
    const el = div().child(s.text);
    if (s.kind === "code") return el.font_family(mono).bg(t.raised).px(3).rounded(3);
    if (s.kind === "bold") return el.font_semibold();
    if (s.kind === "link") return el.text_color(t.accent).cursor_pointer().on_click(() => { if (/^https?:\/\//.test(s.url)) exec("open", [s.url]); });
    return el;
  }

  rendered(text, t, mono) {
    const spans = (list) => h_flex().flex_wrap().text_color(t.foreground).children(list.map((s) => this.span(s, t, mono)));
    const SIZE = { 1: 20, 2: 16, 3: 14 };
    return renderMarkdown(text).map((b, i) => {
      if (b.kind === "gap") return div().id(`md-${i}`).h(6);
      if (b.kind === "h") return div().id(`md-${i}`).pt(6).text_size(SIZE[b.level] ?? 13).font_semibold().child(spans(b.spans));
      if (b.kind === "li") return h_flex().id(`md-${i}`).gap(8).pl(b.depth * 16 + 4).items_start()
        .child(div().w(18).flex_none().text_color(t.dim).child(b.mark)).child(div().flex_1().min_w(0).child(spans(b.spans)));
      if (b.kind === "code") return v_flex().id(`md-${i}`).my(4).p(8).rounded(6).bg(t.raised).font_family(mono).text_size(12).text_color(t.foreground)
        .children(b.lines.map((l, j) => div().id(`md-${i}-${j}`).child(l || " ")));
      return div().id(`md-${i}`).child(spans(b.spans));
    });
  }

  changeRow(r, t) {
    if (r.kind === "file") return h_flex().w_full().h(26).flex_none().px(12).gap(10).items_center().bg(t.surface)
      .child(div().flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground).child(r.file.path))
      .child(div().text_color(t.ansi2).child(`+${r.file.add}`)).child(div().text_color(t.ansi1).child(`−${r.file.del}`));
    if (r.kind === "@") return div().w_full().px(12).h(20).flex_none().truncate().bg(t.raised).text_color(t.dim).child(r.text);
    return h_flex().w_full().h(20).flex_none().gap(10).when(r.kind === "+", (e) => e.bg(t.ansi2 + "18")).when(r.kind === "-", (e) => e.bg(t.ansi1 + "18"))
      .child(div().w(40).flex_none().text_right().text_color(t.dim).child(String(r.number)))
      .child(div().w(10).flex_none().text_color(r.kind === "+" ? t.ansi2 : r.kind === "-" ? t.ansi1 : t.dim).child(r.kind === " " ? "" : r.kind))
      .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(r.text));
  }

  list(id, rows, build, t) {
    return div().relative().flex_1().min_h(0)
      .child(v_virtual_list(id, rows.length, 20, (i) => String(i), (range) => rows.slice(range.start, range.end).map(build)).size_full())
      .child(Scrollbar.vertical(id).viewport_from_layout().absolute().inset_0());
  }

  body(entry, tab, t, mono) {
    const note = (text, bad) => div().flex_1().p(16).text_color(bad ? t.ansi1 : t.dim).child(text);
    if (tab === "changes") {
      const rows = fileRows(this.diff, entry.path);
      return rows.length ? this.list("factory-file-changes", rows, (r) => this.changeRow(r, t), t) : note("No changes in this file.");
    }
    const x = this.texts[entry.path];
    if (!x || x.busy) return note("Reading the file…");
    if (x.text == null) return note(x.note ?? "Nothing to show.");
    if (tab === "rendered") return v_flex().id("factory-file-md").flex_1().min_h(0).overflow_y_scroll().px(20).py(14).gap(4).text_size(13).children(this.rendered(x.text, t, mono));
    const lines = x.text.split("\n").slice(0, SOURCE_CAP);
    return this.list("factory-file-source", lines, (l, i) => h_flex().w_full().h(20).flex_none().gap(10)
      .child(div().w(40).flex_none().text_right().text_color(t.dim).child(String(i + 1)))
      .child(div().flex_1().min_w(0).truncate().font_family(mono).text_color(t.foreground).child(l || " ")), t);
  }

  render(cx) {
    const t = theme();
    const mono = t.typography?.mono ?? "Menlo";
    const p = props() ?? {};
    const entries = this.entries();
    const entry = entries.find((e) => e.path === this.path) ?? entries[0] ?? null;
    const tabs = tabsFor(entry);
    const tab = tabs.includes(this.tab) ? this.tab : defaultTab(entry);
    if (entry && !this.loading) this.need(entry, cx);
    return v_flex().id("factory-file").track_focus(this.handle).size_full().min_h(0).bg(t.popover).rounded(8).text_size(12.5)
      .on_key_down((e, cx) => {
        if (e.key === "escape") closeOverlay(p.overlay);
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(h_flex().flex_none().px(16).py(12).gap(12).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().text_color(t.foreground).child(p.id == null ? "File" : `#${p.id} ${p.title ?? ""}`))
        .child(div().text_size(11).text_color(t.dim).child("Esc closes")))
      .child(this.loading ? div().flex_1().p(16).text_color(t.dim).child("Reading the ticket…")
        : this.error && !this.present.length ? div().flex_1().p(16).text_color(t.ansi1).child(this.error)
        : h_flex().flex_1().min_h(0)
          .child(v_flex().id("factory-file-list").w(240).flex_none().min_h(0).overflow_y_scroll().border_r(1).border_color(t.border).p(8).gap(2)
            .child(div().px(6).pb(4).text_size(11).text_color(t.dim).child("FILES IN THIS TICKET"))
            .when(!entries.length, (el) => el.child(div().px(6).text_color(t.dim).child("No files yet.")))
            .children(entries.map((e, i) => h_flex().id(`file-${i}`).gap(6).px(6).py(4).rounded(5).items_center().cursor_pointer().font_family(mono).text_size(12)
              .when(e === entry, (el) => el.bg(t.hover)).hover((st) => st.bg(t.hover))
              .on_click((_e, cx) => { this.path = e.path; this.tab = null; cx.notify(); })
              .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(e.path))
              .when(e.source === "ticket", (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child("read-only"))))))
          .child(v_flex().flex_1().min_w(0).min_h(0)
            .child(!entry ? div().p(16).text_color(t.dim).child("Nothing to show.")
              : v_flex().flex_1().min_h(0)
                .child(h_flex().flex_none().px(12).pt(8).gap(4).items_center().border_b(1).border_color(t.border)
                  .children(tabs.map((k) => div().id(`tab-${k}`).px(8).py(5).cursor_pointer().border_b(2).border_color(k === tab ? t.accent : t.popover)
                    .text_color(k === tab ? t.foreground : t.muted).hover((st) => st.text_color(t.foreground))
                    .on_click((_e, cx) => { this.tab = k; cx.notify(); }).child(TABS[k])))
                  .child(div().flex_1())
                  .child(div().truncate().text_color(t.dim).font_family(mono).child(entry.path))
                  .when(readOnly(entry), (el) => el.child(div().ml(8).px(6).rounded(4).border(1).border_color(t.border).text_size(10.5).text_color(t.dim).child("written by the factory · read-only"))))
                .child(this.body(entry, tab, t, mono)))));
  }
}
