import { View, div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { theme, exec, notify, run, checking, watchFolder } from "herdr";
import { shapeInbox, cliArgs, STEPS } from "./lib/inbox.js";
import { age } from "./lib/prlist.js";
import { cliCommand } from "./lib/actions.js";
import { status, readReviews, root, repoFilter, pickTicket, openReview } from "./lib/store.js";
import { STACK } from "./lib/pages.js";
import CLI from "./lib/cli.js"; // written by scripts/sync.sh

// The Work inbox (ticket #10023, the owner's prototype, "Direction A: inbox"): what needs you in five
// buckets, one primary button per row. Buttons run the factory CLI; merge asks twice, inline.
export default class FactoryInbox extends View {
  init(_props, cx) {
    this.reviews = null;
    this.q = "";
    this.open = null; // the expanded row's id
    this.arm = null; // the row whose merge button reads "Confirm merge"
    this.busy = null;
    this.input = InputState.new({ placeholder: "Search the inbox" });
    this.input.on("change", (_e, cx) => { this.q = this.input.value(); cx.notify(); });
    cx.spawn(async (cx) => {
      for (;;) {
        this.reviews = (await readReviews()).doc;
        cx.notify();
        if (checking()) return;
        const watch = watchFolder(root());
        await Promise.race([watch, new Promise((done) => cx.timer.after(5000, done))]);
        watch.cancel();
      }
    });
  }

  go(r, cx) {
    const a = r.action.kind;
    if (a === "open-pr") return exec("open", [r.url]);
    if (a === "open-ticket") { pickTicket(r.ticket); return run("layout.select", { stack: STACK, child: "ticket" }); }
    if (a === "open-review") return openReview(`${r.repo}#${r.number}`);
    if (a === "merge" && this.arm !== r.id) {
      this.arm = r.id;
      cx.timer.after(4000, () => { if (this.arm === r.id) { this.arm = null; cx.notify(); } });
      return;
    }
    this.arm = null;
    if (status()?.source !== "daemon") return notify({ title: "This is sample data", body: "Start a factory (factory init) to act.", level: "info", timeout: 3500 });
    this.busy = r.id;
    cx.spawn(async () => {
      const { command, args } = cliCommand(CLI, root(), cliArgs(r));
      const out = await exec(command, args, { timeout: 60000 }).catch((e) => ({ code: 1, stderr: String(e) }));
      this.busy = null;
      if (out.code !== 0) notify({ title: `${r.action.label} failed`, body: (out.stderr || out.stdout || "").replace(/^factory: /, "").trim(), level: "error" });
      else notify({ title: `${r.action.label}: ${r.title}`, level: "success", timeout: 3000 });
      cx.notify();
    });
  }

  render() {
    const t = theme();
    const s = status();
    const repo = repoFilter();
    const scoped = { ...s, prs: (s?.prs ?? []).filter((p) => !repo || p.repo === repo), issues: (s?.issues ?? []).filter((i) => !repo || i.repo === repo) };
    const { buckets, all } = shapeInbox(scoped, { prs: (this.reviews?.prs ?? []).filter((p) => !repo || p.repo === repo) }, this.q);
    const now = Date.now();
    const CI = { pass: t.done, fail: t.blocked, running: t.accent };
    const mark = { pass: "✓", fail: "✗", running: "●" };

    const strip = (r) => h_flex().gap(6).text_size(11).children(STEPS.map((n, i) =>
      div().text_color(i < r.step ? t.done : i === r.step ? t.accent : t.dim).child(`${i < r.step ? "✓" : "○"} ${n}`)));

    const button = (r) => {
      const armed = this.arm === r.id;
      const primary = ["merge", "send-back", "start-review", "send"].includes(r.action.kind);
      return div().id(`act-${r.id}`).flex_none().px(10).py(4).rounded(6).border(1).border_color(armed ? t.blocked : primary ? t.accent : t.border)
        .text_size(12).text_color(primary ? t.foreground : t.muted).cursor_pointer().hover((st) => st.bg(t.hover))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); this.go(r, cx); cx.notify(); })
        .child(this.busy === r.id ? "Working…" : armed ? "Confirm merge" : r.action.label);
    };

    const row = (r) => v_flex().id(`row-${r.id}`).px(8).py(6).gap(3).rounded(6).cursor_pointer().hover((st) => st.bg(t.hover))
      .when(this.open === r.id, (el) => el.bg(t.surface))
      .on_click((_e, cx) => { this.open = this.open === r.id ? null : r.id; cx.notify(); })
      .child(h_flex().gap(8).items_center()
        .child(div().w(40).flex_none().text_size(12).text_color(t.dim).child(`#${r.number}`))
        .child(div().flex_1().min_w_0().truncate().text_color(t.foreground).child(r.title))
        .when(r.ci !== "none", (el) => el.child(div().flex_none().text_size(12).text_color(CI[r.ci] ?? t.dim).child(mark[r.ci] ?? "–")))
        .when(r.additions != null, (el) => el.child(div().flex_none().text_size(12).text_color(t.dim).child(`+${r.additions} −${r.deletions}`)))
        .child(div().w(28).flex_none().text_size(12).text_right().text_color(t.dim).child(r.updated_at ? age(r.updated_at, now) : ""))
        .child(button(r)))
      .when(r.kind !== "review", (el) => el.child(h_flex().gap(10).pl(48).child(strip(r))
        .children(r.labels.map((l) => div().flex_none().text_size(11).text_color(t.dim).child(l)))))
      .when(this.open === r.id, (el) => el.child(div().pl(48).text_size(12).text_color(t.muted)
        .child(`${r.repo ?? ""}${r.files != null ? ` · ${r.files} files` : ""}${r.ticket != null ? ` · ticket #${r.ticket}` : ""}`)));

    return v_flex().id("inbox").size_full().p(16).gap(8).bg(t.background).rounded(10).text_size(13)
      .child(h_flex().id("search").h(28).px(8).rounded(6).border(1).border_color(t.input).bg(t.surface)
        .child(Input.new(this.input).flex_1().h_full().text_size(12.5).text_color(t.foreground)))
      .child(v_flex().id("inbox-list").flex_1().min_h_0().gap(2).overflow_y_scroll()
        .children(buckets.flatMap((b) => [
          h_flex().id(`bucket-${b.key}`).pt(10).pb(2).px(8).gap(8).items_baseline()
            .child(div().text_color(t.foreground).font_semibold().child(b.title))
            .child(div().text_size(12).text_color(t.dim).child(String(b.rows.length)))
            .child(div().text_size(12).text_color(t.dim).child(b.hint)),
          ...(b.rows.length ? b.rows.map(row) : [div().px(8).text_size(12).text_color(t.dim).child("Nothing here.")]),
        ])))
      .when(!all.length && !this.q, (el) => el.child(div().p(12).text_color(t.dim).child("Nothing needs you.")));
  }
}
