import { View, div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, TextView } from "gpui-base";
import { theme, exec, run, watchFolder, checking } from "herdr";
import { STACK } from "./lib/pages.js";
import { shapeIssues, key, age, CHIPS, sendAsk, goalAsk } from "./lib/issues.js";
import { keyAction, clamp } from "./lib/keys.js";
import { readIssues, ask, root, pickTicket } from "./lib/store.js";

// The Issues page (ticket #10019, the owner's prototype): your open assigned issues with search and
// filter chips; the opened one beside it, with "Send to factory" (a ticket in grooming) or, once
// it is one, "Go to ticket #N".
export default class FactoryIssues extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.rows = null;
    this.q = "";
    this.chips = new Set();
    this.at = 0;
    this.opened = null;
    this.input = InputState.new({ placeholder: "Search issues, or label:bug" });
    this.input.on("change", (_e, cx) => { this.q = this.input.value(); this.at = 0; cx.notify(); });
    this.input.on("focus", () => { this.typing = true; });
    this.input.on("blur", () => { this.typing = false; });
    cx.spawn(async (cx) => {
      for (;;) {
        this.rows = readIssues();
        cx.notify();
        if (checking()) return;
        const watch = watchFolder(root());
        await Promise.race([watch, new Promise((done) => cx.timer.after(5000, done))]);
        watch.cancel();
      }
    });
  }

  toggle(chip) { this.chips.has(chip) ? this.chips.delete(chip) : this.chips.add(chip); this.at = 0; }
  shown(all) { return all.find((i) => key(i) === this.opened) ?? null; }

  // "Go to ticket #N" opens the ticket page; "Send to factory" asks first.
  send(i) { i.ticket != null ? this.goTo(i.ticket) : ask(sendAsk(i)); }
  goTo(id) { pickTicket(id); run("layout.select", { stack: STACK, child: "ticket" }); }

  key(e, all, cx) {
    if (this.typing) {
      if (e.key === "escape") { this.handle.focus(); cx.stop_propagation(); }
      return;
    }
    if (e.key === "/") { this.input.focus(); cx.stop_propagation(); return; }
    const a = keyAction(e);
    const i = all[this.at];
    const cur = this.shown(all) ?? i;
    if (a?.kind === "move") this.at = clamp(this.at + a.delta, all.length);
    else if (a?.kind === "open" && i) { if (this.opened === key(i)) this.send(i); else this.opened = key(i); }
    else if (a?.kind === "github" && cur) exec("open", [cur.url]);
    else if (a?.kind === "regroom" && cur && cur.ticket == null) ask(goalAsk(cur)); // g: edit as a goal
    else return;
    cx.stop_propagation();
    cx.notify();
  }

  render() {
    const t = theme();
    const rows = this.rows ?? [];
    const all = shapeIssues(rows, { q: this.q, chips: this.chips });
    if (this.at >= all.length) this.at = clamp(this.at, all.length);
    const sel = this.shown(all);
    const now = Date.now();
    const focused = this.handle.is_focused();
    const pill = (id, label, on, click) => div().id(id).px(10).py(3).rounded_full().border(1).border_color(on ? t.accent : t.border)
      .text_size(12).text_color(on ? t.foreground : t.muted).when(on, (el) => el.bg(t.selected)).cursor_pointer().hover((st) => st.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => { click(); cx.notify(); }).child(label);
    const button = (id, label, primary, click) => div().id(id).px(12).py(5).rounded(6).border(1).border_color(primary ? t.accent : t.border)
      .text_size(12.5).text_color(primary ? t.accent_foreground : t.foreground).when(primary, (el) => el.bg(t.accent))
      .cursor_pointer().hover((st) => st.opacity(0.85)).on_click((_e, cx) => { cx.stop_propagation(); click(); }).child(label);

    const row = (i, n) => v_flex().id(`issue-${key(i)}`).px(8).py(6).gap(2).rounded(6).cursor_pointer()
      .when(sel && key(sel) === key(i), (el) => el.bg(t.surface))
      .when(focused && n === this.at, (el) => el.bg(t.selected))
      .hover((st) => st.bg(t.hover))
      .on_click((_e, cx) => { this.at = n; this.opened = key(i); this.handle.focus(); cx.notify(); })
      .child(h_flex().gap(8).items_baseline()
        .child(div().w(34).flex_none().text_size(12).text_color(t.dim).child(`#${i.number}`))
        .child(div().flex_1().min_w_0().truncate().text_color(t.foreground).child(i.title))
        .child(div().flex_none().text_size(12).text_color(i.ticket != null ? t.accent : t.dim).child(i.ticket != null ? `ticket #${i.ticket}` : "not queued"))
        .child(div().w(28).flex_none().text_size(12).text_right().text_color(t.dim).child(i.updated_at ? age(i.updated_at, now) : "")))
      .child(h_flex().gap(8).pl(42).text_size(12).text_color(t.muted)
        .child(div().truncate().child(`${i.author ?? "unknown"} · ${i.comments ?? 0} comments`))
        .children(i.labels.map((l) => div().flex_none().text_color(t.dim).child(l))));

    const detail = (i) => v_flex().id("issue-detail").flex_1().min_w_0().p(16).gap(10).rounded(10).bg(t.surface).border(1).border_color(t.border).overflow_y_scroll()
      .child(h_flex().items_center().gap(8)
        .child(div().text_size(12).text_color(t.dim).child(`${i.repo} #${i.number}`))
        .child(div().flex_1())
        .child(div().id("github").text_size(12.5).text_color(t.accent).cursor_pointer().hover((st) => st.text_color(t.foreground))
          .on_click((_e, cx) => { cx.stop_propagation(); exec("open", [i.url]); }).child("Open on GitHub ↗  o")))
      .child(div().text_size(16).font_semibold().text_color(t.foreground).child(i.title))
      .child(div().text_size(12).text_color(t.muted).child(`${i.author ?? "unknown"} · ${i.comments ?? 0} comments${i.updated_at ? ` · updated ${age(i.updated_at, now)} ago` : ""}${i.labels.length ? ` · ${i.labels.join(", ")}` : ""}`))
      .child(div().text_size(12).text_color(t.dim).child(i.ticket != null
        ? `Ticket #${i.ticket} is working on this.`
        : "Send to factory creates a ticket in grooming: the triage agent reads the issue and asks what it needs before building."))
      .child(h_flex().gap(8)
        .child(i.ticket != null ? button("go", `Go to ticket #${i.ticket}`, true, () => this.send(i)) : button("send", "Send to factory ⏎", true, () => this.send(i)))
        .when(i.ticket == null, (el) => el.child(button("goal", "Edit as a goal  g", false, () => ask(goalAsk(i))))))
      .child(div().text_size(12).text_color(t.dim).child(`gh issue view ${i.number}`))
      .child(TextView.markdown(`issue-md-${key(i)}`, i.body?.trim() || "No description."));

    return v_flex().id("issues").size_full().p(16).gap(8).bg(t.background).rounded(10).text_size(13)
      .track_focus(this.handle).on_mouse_down("left", () => this.handle.focus()).on_key_down((e, cx) => this.key(e, all, cx))
      .child(h_flex().gap(6).items_center()
        .child(h_flex().id("search").flex_1().min_w_0().h(28).px(8).rounded(6).border(1).border_color(t.input).bg(t.surface)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.input).flex_1().h_full().text_size(12.5).text_color(t.foreground)))
        .child(div().flex_none().text_size(11.5).text_color(t.dim).child("Open, assigned to you")))
      .child(h_flex().gap(6).flex_wrap().children(CHIPS.map((c) => pill(`chip-${c}`, c, this.chips.has(c), () => this.toggle(c)))))
      .when(!this.rows, (el) => el.child(div().p(12).text_color(t.dim).child("No issues yet: the factory's sync hasn't written any.")))
      .when(!!this.rows, (el) => el.child(h_flex().flex_1().min_h_0().items_stretch().gap(12)
        .child(v_flex().id("issue-list").min_w_0().gap(2).overflow_y_scroll().when(!!sel, (l) => l.w(380).flex_none()).when(!sel, (l) => l.flex_1())
          .children(all.map(row))
          .when(!all.length, (l) => l.child(div().p(12).text_color(t.dim).child("No issues match."))))
        .when(!!sel, (el2) => el2.child(detail(sel)))));
  }
}
