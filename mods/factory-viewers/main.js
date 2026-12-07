// A file, drawn by the viewer its extension picks (lib/viewers.js): markdown with an outline, a JSON
// tree, a CSV table, a PDF page by page, else code with its colours. Props { path }. The dock
// (ticket 4) mounts it; a click on a file link in markdown publishes the path under OPEN_KEY for the dock.
// Shown only with V2_UI on.
import { View, div, image } from "gpui-kit";
import { h_flex, v_flex, TextView, EditorState, Editor, v_virtual_list, Scrollbar } from "gpui-base";
import { theme, props, readTextFile, exec, appHome, setShared, checking } from "herdr";
import { describe, language, toc, fileLinks, parseJson, jsonRows, parseCsv } from "./lib/viewers.js";
import { v2UI } from "./lib/model.js";
import { status } from "./lib/store.js";
import { openFile } from "./lib/fileview.js";
import { splitMermaid } from "./lib/mermaid.js";
import { diagram, fit } from "./lib/mermaidview.js";

export const OPEN_KEY = "factory.viewer.open";
const hash = (s) => [...s].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) | 0, 7).toString(36);

// A PDF page as a PNG inside Herdr's folder (image() reads nothing else). pdftoppm when there is one,
// else macOS Quick Look (first page only). Returns the image path, or null.
async function pdfPage(path, n) {
  const out = `${appHome()}/factory-viewers`;
  const name = `${hash(path)}-${n}`;
  await exec("mkdir", ["-p", out]);
  const a = await exec("pdftoppm", ["-png", "-r", "100", "-f", String(n), "-l", String(n), "-singlefile", path, `${out}/${name}`]).catch(() => null);
  if (a?.code === 0) return { image: `factory-viewers/${name}.png`, more: true };
  if (n > 1) return null;
  const b = await exec("qlmanage", ["-t", "-s", "1200", "-o", out, path]).catch(() => null);
  if (b?.code !== 0) return null;
  await exec("mv", ["-f", `${out}/${path.split("/").pop()}.png`, `${out}/${name}.png`]);
  return { image: `factory-viewers/${name}.png`, more: false };
}

export default class FactoryViewers extends View {
  init(_p, cx) {
    this.shown = null; // the path loaded
    this.doc = null; // describe() of it
    this.toggled = new Set();
    this.editor = null;
    this.page = 1;
    this.pdf = null;
    this.load(cx);
  }

  load(cx) {
    const path = props()?.path;
    if (!path || path === this.shown || checking()) return;
    this.shown = path;
    this.toggled = new Set();
    this.page = 1;
    this.pdf = null;
    cx.spawn(async (cx) => {
      if (path.toLowerCase().endsWith(".pdf")) { this.doc = { kind: "pdf" }; await this.showPage(1); cx.notify(); return; }
      const text = await readTextFile(path);
      this.doc = text == null ? { kind: "missing" } : describe(path, text);
      this.editor = null;
      if (this.doc.kind === "text") {
        const t = theme();
        this.editor = EditorState.new({ language: language(path), value: this.doc.text, readonly: true, soft_wrap: true,
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, number: t.ansi3, constant: t.ansi4, boolean: t.ansi3 } });
      }
      cx.notify();
    });
  }

  async showPage(n) {
    const r = await pdfPage(this.shown, n);
    if (r) { this.page = n; this.pdf = r; } else if (n === 1) this.pdf = { image: null, more: false };
  }

  note(t, text) { return div().p(16).text_color(t.dim).child(text); }

  // The markdown cut at its ```mermaid blocks: text as TextView, each diagram as its image (or, while
  // it is drawn, or if it can't be, the block as code).
  mdParts(t) {
    const id = `viewers-${hash(this.shown)}`;
    const parts = splitMermaid(this.doc.text);
    if (parts.length === 1 && parts[0].md != null) return [TextView.markdown(id, this.doc.text)];
    return parts.map((p, n) => {
      if (p.md != null) return TextView.markdown(`${id}-${n}`, p.md);
      let d = null;
      try { d = diagram(p.mermaid, t, this.rcx); } catch { d = null; }
      if (!d) return TextView.markdown(`${id}-${n}`, p.source);
      const { w, h } = fit(d, 720);
      return div().w_full().p(12).rounded(8).bg(t.surface).border_1().border_color(t.border).overflow_hidden().child(image(d.rel).w(w).h(h));
    });
  }

  markdown(t) {
    const heads = toc(this.doc.text), links = fileLinks(this.doc.text);
    const chip = (id, label, run) => div().id(id).px(8).py(2).rounded(6).text_size(12).text_color(t.accent).cursor_pointer().hover((s) => s.bg(t.hover)).on_click(run).child(label);
    return h_flex().flex_1().min_h(0)
      .child(v_flex().id("viewers-toc").w(200).flex_none().h_full().p(8).gap(2).border_r(1).border_color(t.border).overflow_y_scrollbar()
        .child(div().px(8).pb(6).text_size(11).text_color(t.dim).child("Contents"))
        .children(heads.length ? heads.map((h, i) => div().id(`toc-${i}`).pl(8 + (h.level - 1) * 10).py(2).truncate().text_size(12).text_color(t.muted).child(h.title)) : [div().px(8).text_size(12).text_color(t.dim).child("No headings")]))
      .child(v_flex().id("viewers-md").flex_1().min_w(0).h_full().p(16).gap(8).overflow_y_scrollbar()
        .children(this.mdParts(t))
        .when(links.length > 0, (el) => el.child(v_flex().gap(2).pt(8).border_t(1).border_color(t.border)
          .child(div().text_size(11).text_color(t.dim).child("Linked files"))
          .children(links.map((l) => chip(`link-${l}`, l, () => setShared(OPEN_KEY, { path: this.resolve(l), at: Date.now() })))))));
  }

  resolve(rel) {
    const dir = this.shown.slice(0, this.shown.lastIndexOf("/"));
    return rel.startsWith("/") ? rel : `${dir}/${rel}`;
  }

  json(t) {
    const parsed = parseJson(this.doc.text);
    const rows = jsonRows(parsed.value, this.toggled);
    return div().relative().flex_1().min_h(0)
      .child(v_virtual_list("viewers-json", rows.length, 22, (i) => String(i), (range) => rows.slice(range.start, range.end).map((r) =>
        h_flex().id(`j-${r.id}`).w_full().h(22).flex_none().pl(12 + r.depth * 16).gap(6).items_center().cursor_pointer()
          .when(r.kind === "container", (el) => el.on_click((_e, cx) => { this.toggled.has(r.id) ? this.toggled.delete(r.id) : this.toggled.add(r.id); cx.notify(); }))
          .child(div().w(10).flex_none().text_color(t.dim).child(r.kind === "container" ? (r.open ? "▾" : "▸") : ""))
          .child(div().text_color(t.ansi4).child(r.key))
          .child(div().min_w_0().truncate().text_color(r.kind === "string" ? t.ansi2 : r.kind === "container" ? t.dim : t.ansi3).child(r.value)))).size_full())
      .child(Scrollbar.vertical("viewers-json").viewport_from_layout().absolute().inset_0());
  }

  csv(t) {
    const [head = [], ...body] = parseCsv(this.doc.text);
    const cell = (c, i, bold) => div().w(160).flex_none().px(8).truncate().text_color(bold ? t.foreground : t.muted).when(bold, (el) => el.font_semibold()).child(c);
    return v_flex().flex_1().min_h(0)
      .child(h_flex().h(28).flex_none().items_center().bg(t.surface).border_b(1).border_color(t.border).children(head.map((c, i) => cell(c, i, true))))
      .child(div().relative().flex_1().min_h(0)
        .child(v_virtual_list("viewers-csv", body.length, 24, (i) => String(i), (range) => body.slice(range.start, range.end).map((r) =>
          h_flex().w_full().h(24).flex_none().items_center().children(r.map((c, i) => cell(c, i, false))))).size_full())
        .child(Scrollbar.vertical("viewers-csv").viewport_from_layout().absolute().inset_0()));
  }

  pdf_(t) {
    if (!this.pdf?.image) return v_flex().gap(8).child(this.note(t, "No PDF renderer found (install poppler for pdftoppm).")).child(this.openButton(t));
    const go = (n) => (_e, cx) => cx.spawn(async (cx) => { await this.showPage(n); cx.notify(); });
    const btn = (id, label, on, run) => div().id(id).px(8).py(2).rounded(6).border(1).border_color(t.border).text_size(12).text_color(on ? t.muted : t.dim).when(on, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(run)).child(label);
    return v_flex().flex_1().min_h(0).gap(8).p(12)
      .child(h_flex().gap(8).items_center().flex_none()
        .child(btn("pdf-prev", "◀", this.page > 1, go(this.page - 1)))
        .child(div().text_size(12).text_color(t.muted).child(`Page ${this.page}`))
        .child(btn("pdf-next", "▶", this.pdf.more, go(this.page + 1))))
      .child(div().id("viewers-pdf").flex_1().min_h(0).overflow_y_scrollbar().child(image(this.pdf.image).w_full()));
  }

  openButton(t) {
    return div().id("viewers-open").self_start().mx(16).px(8).py(2).rounded(6).border(1).border_color(t.border).text_size(12).text_color(t.muted).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click(() => openFile(this.shown)).child("Open externally");
  }

  body(t) {
    const d = this.doc;
    if (!d) return this.note(t, "Reading…");
    if (d.kind === "missing") return this.note(t, "Can't read this file.");
    if (d.kind === "binary") return v_flex().child(this.note(t, `Binary file, ${(d.size / 1024).toFixed(0)} KB.`)).child(this.openButton(t));
    if (d.kind === "markdown") return this.markdown(t);
    if (d.kind === "json") return this.json(t);
    if (d.kind === "csv") return this.csv(t);
    if (d.kind === "pdf") return this.pdf_(t);
    return v_flex().flex_1().min_h(0)
      .children(d.truncated ? [div().flex_none().px(14).py(4).text_size(12).text_color(t.ansi3).child(`Larger than 1 MB: showing the first part as plain text.`)] : [])
      .children(d.notice ? [div().flex_none().px(14).py(4).text_size(12).text_color(t.dim).child(d.notice)] : [])
      .child(div().flex_1().min_h(0).p(4).when(Boolean(this.editor), (el) => el.child(Editor.new(this.editor).size_full())));
  }

  render(cx) {
    this.rcx = cx; // valid for this render only: a diagram starts its file task with it
    const t = theme();
    if (!v2UI(status())) return div();
    this.load(cx);
    return v_flex().id("factory-viewers").size_full().min_h(0).bg(t.background).rounded(10).border(1).border_color(t.border).text_size(13)
      .child(h_flex().h(36).flex_none().px(14).gap(10).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w_0().truncate().font_semibold().text_color(t.foreground).child(this.shown?.split("/").pop() ?? "No file")))
      .child(this.body(t));
  }
}
