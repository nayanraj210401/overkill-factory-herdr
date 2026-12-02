import { View, div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, TextView } from "gpui-base";
import { theme, exec, checking, watchFolder } from "herdr";
import { shapePrs, key, age, ciMark, ciText, summaryText, timelineRows, needsYou, CHIPS, SORTS, TABS } from "./lib/prlist.js";
import { keyAction, clamp } from "./lib/keys.js";
import { readPrs, root, repoFilter } from "./lib/store.js";

// The Pull requests page (ticket #10018, the owner's prototype): PRs grouped Authored / Review
// requested / Others with search, filter chips, sort; the opened PR beside it with Summary and
// Timeline. Scope follows the rail: the shown factory, or every factory under All.
export default class FactoryPrs extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.res = { doc: null, error: null, missing: true };
    this.q = "";
    this.chips = new Set();
    this.sort = "Updated";
    this.at = 0; // the highlighted row, in shapePrs().all order
    this.opened = null; // key() of the PR shown beside the list; null shows none
    this.tab = TABS[0];
    this.input = InputState.new({ placeholder: "Search pull requests, or label:bug" });
    this.input.on("change", (_e, cx) => { this.q = this.input.value(); this.at = 0; cx.notify(); });
    this.input.on("focus", () => { this.typing = true; });
    this.input.on("blur", () => { this.typing = false; });
    cx.spawn(async (cx) => {
      for (;;) {
        this.res = await readPrs();
        cx.notify();
        if (checking()) return;
        const watch = watchFolder(root());
        await Promise.race([watch, new Promise((done) => cx.timer.after(5000, done))]);
        watch.cancel();
      }
    });
  }

  toggle(chip) { this.chips.has(chip) ? this.chips.delete(chip) : this.chips.add(chip); this.at = 0; }
  nextSort() { this.sort = SORTS[(SORTS.indexOf(this.sort) + 1) % SORTS.length]; }

  // Keys bubble up from the search box too: leave them to it while it has focus.
  key(e, all, cx) {
    if (this.typing) {
      if (e.key === "escape") { this.handle.focus(); cx.stop_propagation(); }
      return;
    }
    if (e.key === "/") { this.input.focus(); cx.stop_propagation(); return; }
    if (e.key === "1" || e.key === "2") this.tab = TABS[Number(e.key) - 1];
    else {
      const a = keyAction(e);
      const p = all[this.at];
      if (a?.kind === "move") this.at = clamp(this.at + a.delta, all.length);
      else if (a?.kind === "open" && p) { this.opened = key(p); this.tab = TABS[0]; }
      else if (a?.kind === "github" && (this.shown(all) ?? p)) exec("open", [(this.shown(all) ?? p).url]);
      else return;
    }
    cx.stop_propagation();
    cx.notify();
  }

  shown(all) { return all.find((p) => key(p) === this.opened) ?? null; }

  render() {
    const t = theme();
    const { doc, error } = this.res;
    const { groups, all } = shapePrs(doc, { q: this.q, chips: this.chips, sort: this.sort });
    if (this.at >= all.length) this.at = clamp(this.at, all.length);
    const sel = this.shown(all);
    const now = Date.now();
    const focused = this.handle.is_focused();
    const CI = { pass: t.done, fail: t.blocked, running: t.accent, none: t.dim };
    const pill = (id, label, on, click) => div().id(id).px(10).py(3).rounded_full().border(1).border_color(on ? t.accent : t.border)
      .text_size(12).text_color(on ? t.foreground : t.muted).when(on, (el) => el.bg(t.selected)).cursor_pointer().hover((st) => st.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => { click(); cx.notify(); }).child(label);

    const row = (p) => {
      const i = all.indexOf(p);
      return v_flex().id(`pr-${key(p)}`).px(8).py(6).gap(2).rounded(6).cursor_pointer()
        .when(sel && key(sel) === key(p), (el) => el.bg(t.surface))
        .when(focused && i === this.at, (el) => el.bg(t.selected))
        .hover((st) => st.bg(t.hover))
        .on_click((_e, cx) => { this.at = i; this.opened = key(p); this.tab = TABS[0]; this.handle.focus(); cx.notify(); })
        .child(h_flex().gap(8).items_baseline()
          .child(div().w(34).flex_none().text_size(12).text_color(t.dim).child(`#${p.number}`))
          .child(div().flex_1().min_w_0().truncate().text_color(p.state === "draft" ? t.muted : t.foreground).child(p.title))
          .child(div().flex_none().text_size(12).text_color(CI[p.ci]).child(ciMark(p)))
          .child(div().flex_none().text_size(12).text_color(t.dim).child(`+${p.additions} −${p.deletions}`))
          .child(div().w(28).flex_none().text_size(12).text_right().text_color(t.dim).child(age(p.updated_at, now))))
        .child(h_flex().gap(8).pl(42).text_size(12).text_color(t.muted)
          .child(div().truncate().child(`${p.author}${p.factory ? ` · ${p.factory}` : ` · ${p.repo}`}`))
          .when(p.state !== "open", (el) => el.child(div().flex_none().text_color(p.state === "conflict" ? t.blocked : t.dim).child(p.state)))
          .when(p.ticket != null, (el) => el.child(div().flex_none().text_color(t.accent).child(`ticket #${p.ticket}`)))
          .children(p.labels.map((l) => div().flex_none().text_color(t.dim).child(l))));
    };

    const list = v_flex().id("pr-list").min_w_0().gap(2).overflow_y_scroll()
      .children(groups.flatMap((g) => [
        h_flex().pt(8).pb(2).px(8).gap(6).text_size(12).text_color(t.dim).child(g.title).child(div().child(String(g.prs.length))),
        ...g.prs.map(row),
      ]))
      .when(!all.length, (el) => el.child(div().p(12).text_color(t.dim).child(doc ? "No pull requests match." : "")));

    const detail = (p) => v_flex().id("pr-detail").flex_1().min_w_0().p(16).gap(10).rounded(10).bg(t.surface).border(1).border_color(t.border).overflow_y_scroll()
      .child(h_flex().items_center().gap(8)
        .child(div().text_size(12).text_color(t.dim).child(`${p.repo} #${p.number}`))
        .child(div().flex_1())
        .child(div().id("github").text_size(12.5).text_color(t.accent).cursor_pointer().hover((st) => st.text_color(t.foreground))
          .on_click((_e, cx) => { cx.stop_propagation(); exec("open", [p.url]); }).child("Open on GitHub ↗  o")))
      .child(div().text_size(16).font_semibold().text_color(t.foreground).child(p.title))
      .child(div().text_size(12).text_color(t.muted).child(`${p.author} · updated ${age(p.updated_at, now)} ago${p.ticket != null ? ` · from ticket #${p.ticket}` : ""}`))
      .child(div().text_size(12).text_color(t.dim).child(`main ← ${p.head} · ${p.files} files +${p.additions} −${p.deletions}${p.state === "conflict" ? " · ⚠ conflicts" : ""}`))
      .child(div().text_size(12.5).text_color(CI[p.ci]).child(`${ciMark(p)} ${ciText(p)}`))
      .child(h_flex().gap(4).pt(4).border_t(1).border_color(t.border)
        .children(TABS.map((n) => pill(`tab-${n}`, n, this.tab === n, () => { this.tab = n; }))))
      .child(this.tab === "Summary"
        ? TextView.markdown(`pr-md-${key(p)}`, summaryText(p))
        : v_flex().gap(4).children(timelineRows(p, now).map((r) => h_flex().gap(10).items_baseline()
            .child(div().w(34).flex_none().text_size(12).text_right().text_color(t.dim).child(r.age))
            .child(div().w(14).flex_none().text_color(r.kind === "ok" ? t.done : r.kind === "bad" ? t.blocked : t.accent).child(r.kind === "ok" ? "✓" : r.kind === "bad" ? "✗" : "●"))
            .child(div().flex_1().min_w_0().text_color(t.muted).child(r.text.replace(/\*\*/g, ""))))));

    return v_flex().id("prs").size_full().p(16).gap(8).bg(t.background).rounded(10).text_size(13)
      .track_focus(this.handle).on_mouse_down("left", () => this.handle.focus()).on_key_down((e, cx) => this.key(e, all, cx))
      .child(h_flex().gap(6).items_center()
        .child(h_flex().id("search").flex_1().min_w_0().h(28).px(8).rounded(6).border(1).border_color(t.input).bg(t.surface)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.input).flex_1().h_full().text_size(12.5).text_color(t.foreground)))
        .child(pill("sort", `Sort: ${this.sort}`, false, () => this.nextSort()))
        .child(div().flex_none().text_size(11.5).text_color(t.dim).child(repoFilter() ? "This repo" : "This factory")))
      .child(h_flex().gap(6).flex_wrap().children(CHIPS.map((c) => pill(`chip-${c}`, c, this.chips.has(c), () => this.toggle(c)))))
      .when(!!error, (el) => el.child(div().p(12).text_color(t.dim).child(error)))
      .when(!doc && !error, (el) => el.child(div().p(12).text_color(t.dim).child("No pull requests yet: the factory's PR sync hasn't written any.")))
      .when(!!doc, (el) => el.child(h_flex().flex_1().min_h_0().items_stretch().gap(12)
        .child(list.when(!!sel, (l) => l.w(380).flex_none()).when(!sel, (l) => l.flex_1()))
        .when(!!sel, (el2) => el2.child(detail(sel)))));
  }
}
