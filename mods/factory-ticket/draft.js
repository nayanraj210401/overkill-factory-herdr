// The blank new-ticket page (docs prototype "1 New · blank"): what "+ New ticket" opens. The draft lives in this
// window (lib/draft.js) until a path runs: Talk it through (`factory new`, then `factory groom`) or Already groomed
// (`factory new --blueprint … --start`). Discarding it calls no daemon. Every element is built per use: one parent each.
import { div } from "gpui-kit";
import { h_flex, v_flex, TextareaState, Textarea } from "gpui-base";
import { theme, exec, notify, readTextFile } from "herdr";
import { root, draft, patchDraft, dropDraft, pickTicket } from "./lib/store.js";
import { cliCommand } from "./lib/actions.js";
import { DRAFT_PATHS, draftRun, newTicketId, draftBlueprints } from "./lib/draft.js";
import { RUN_TABS, NO_PIPELINE } from "./lib/ticketchat.js";
import CLI from "./lib/cli.js"; // written by scripts/sync.sh

const mono = () => theme().typography?.mono ?? "Menlo";
const HINTS = {
  blueprint: "No blueprint yet. After you push, triage reads this repo's blueprints, picks one and its steps appear here. Talk it through first, or push straight away.",
  activity: "Activity fills in once the ticket is in the factory: what agents did, and what the daemon did on its own.",
  brief: "The brief fills in as you talk: goal, what done means, what's out of scope, which blueprint.",
  memory: "Memory starts when you talk. After you push, a short digest carries the ticket from step to step.",
  changes: "No changes yet. Files appear here as the builders edit them.",
  sessions: "Sessions need a ticket. Once you push or start talking, you can add your own session here next to the factory ones.",
};

export class DraftPage {
  constructor(cx) {
    this.tab = "blueprint";
    this.busy = null; // the path whose commands are running
    this.bps = null; // blueprints.json's names, for the Already groomed chips
    this.bpAt = 0;
    this.focused = false;
    this.handle = cx.focus_handle();
    this.input = TextareaState.new({ placeholder: "Paste an issue link, describe the bug or idea, or drop a spec…" });
    this.input.set_auto_grow(2, 8);
    this.input.on("submit", (e, cx2) => { if (!e?.shift) this.run(draft()?.path ?? "talk", cx2); });
  }

  // Called by the Ticket page whenever it draws something else, so the box takes focus again next time.
  leave() { this.focused = false; }

  discard(cx) {
    if (this.busy) return;
    this.input.set_value("");
    dropDraft(); // no daemon call: the draft was only ever in this window
    cx.notify();
  }

  loadBlueprints(cx) {
    if (Date.now() - this.bpAt < 5000) return;
    this.bpAt = Date.now();
    cx.spawn(async (cx) => {
      let doc = null;
      try { doc = JSON.parse((await readTextFile(`${root()}/blueprints.json`)) ?? "null"); } catch {}
      const list = Array.isArray(doc?.blueprints) ? doc.blueprints.filter((b) => !b.error && Array.isArray(b.stages)).map((b) => b.name) : null;
      if (JSON.stringify(list) !== JSON.stringify(this.bps)) { this.bps = list; cx.notify(); }
    });
  }

  // Runs a path's commands in order, then swaps the page for the real ticket.
  run(path, cx) {
    if (this.busy) return;
    const s = this.s;
    const r = draftRun(path, this.input.value(), draft()?.bp);
    if (r.error) return notify({ title: r.error, level: "info", timeout: 2500 });
    if (s?.source !== "daemon") return notify({ title: "This is sample data", body: "Start a factory (factory init) to create a ticket.", level: "info", timeout: 3500 });
    this.busy = path;
    cx.notify();
    cx.spawn(async (cx) => {
      let id = null;
      for (const step of r.steps) {
        const args = step.map((a) => (a === "@id" ? String(id) : a));
        if (args.includes("null")) break;
        const c = cliCommand(CLI, root(), args);
        const out = await exec(c.command, c.args, { timeout: 60000 }).catch((e) => ({ code: 1, stdout: "", stderr: String(e) }));
        if (out.code !== 0) {
          notify({ title: id == null ? "Couldn't create the ticket" : `#${id} added, but ${args[0]} failed`, body: String(out.stderr || out.stdout).replace(/^factory: /, "").trim().split("\n")[0].slice(0, 300), level: "error" });
          if (id == null) { this.busy = null; cx.notify(); return; }
          break;
        }
        if (args[0] === "new") id = newTicketId(`${out.stdout}\n${out.stderr}`);
      }
      this.busy = null;
      notify({ title: r.done, level: "success", timeout: 3000 });
      this.input.set_value("");
      dropDraft();
      if (id != null) pickTicket(id); // the page becomes the real ticket
      cx.notify();
    });
  }

  render(factory, s, cx) {
    const t = theme();
    this.s = s;
    const d = draft() ?? { path: null, bp: null };
    if (!this.focused) { this.focused = true; cx.timer?.after?.(400, () => this.input.focus?.()); }
    if (s.source !== "fixture") this.loadBlueprints(cx);
    const path = d.path;
    const btn = (id, text, on, tone) => h_flex().id(id).flex_none().px(9).py(2).rounded(6).border(1).items_center().text_size(12).cursor_pointer()
      .border_color(tone === "primary" ? t.accent : t.border).bg(tone === "primary" ? t.accent : t.background).text_color(tone === "primary" ? t.background : t.muted)
      .hover((st) => st.text_color(tone === "primary" ? t.background : t.foreground)).on_click(on).child(text);
    const chip = (id, label, value, on) => h_flex().id(id).gap(4).px(8).py(2).rounded(5).border(1).text_size(11.5).border_color(t.border).text_color(t.muted)
      .child(div().child(label)).child(div().text_color(t.foreground).child(value));
    const hint = (id, text) => div().id(id).px(10).py(8).rounded(8).border(1).border_dashed().border_color(t.border).text_size(12).text_color(t.muted).child(text);

    // Top bar and header: "New ticket" with no id, one Interview step, nothing in the factory yet.
    const top = h_flex().id("draft-top").flex_none().gap(6).px(16).py(7).items_center().border_b(1).border_color(t.border)
      .child(h_flex().flex_1().min_w_0().gap(6).text_color(t.muted).child(div().child(`${factory} ›`)).child(div().text_color(t.foreground).child("New ticket")))
      .child(btn("draft-discard", "Discard  Esc", (_e, cx2) => this.discard(cx2)))
      .child(btn("draft-panel", "Run panel", (_e, cx2) => { this.panel = this.panel === false; cx2.notify(); }));
    const strip = h_flex().id("draft-strip").gap(4).items_center().text_size(12)
      .child(h_flex().flex_none().gap(5).px(9).py(2).rounded(999).border(1).border_color(t.accent).bg(`${t.accent}1f`).items_center().text_color(t.accent)
        .child(div().size(7).flex_none().rounded_full().bg(t.accent).loop("opacity", { from: 1, to: 0.3, period: 1400 })).child(div().child("Interview")))
      .child(div().text_color(t.dim).child("›"))
      .child(div().text_color(t.muted).child(NO_PIPELINE));
    const head = v_flex().id("draft-head").flex_none().gap(8).px(20).pt(12).pb(10).border_b(1).border_color(t.border)
      .child(div().text_size(16).font_semibold().text_color(t.foreground).child("New ticket"))
      .child(h_flex().gap(6).flex_wrap().items_center()
        .child(chip("draft-chip-state", "", "draft · not in the factory yet"))
        .child(chip("draft-chip-bp", "blueprint", "none yet · triage picks it after you push")))
      .child(strip);
    const banner = h_flex().id("draft-banner").flex_none().gap(8).px(20).py(7).items_center().border_b(1).border_color(t.border).text_size(12.5)
      .child(div().size(8).flex_none().rounded_full().bg(t.accent))
      .child(div().flex_none().font_semibold().text_color(t.foreground).child("Interview"))
      .child(div().flex_1().min_w_0().truncate().text_color(t.muted).child("triage is ready · nothing has started, nothing runs until you push"));

    // The empty state: what are we building, the two paths, and the Already groomed form.
    const card = (p) => v_flex().id(`draft-path-${p.id}`).flex_1().w(0).min_w(0).h(148).overflow_hidden().p(12).gap(4).rounded(10).border(1)
      .border_color((p.id === "talk" ? !path : path === p.id) ? t.accent : t.border).bg(t.background)
      .cursor_pointer().hover((st) => st.border_color(t.accent)).tooltip(p.tip)
      .on_click((_e, cx2) => { patchDraft({ path: p.id === "talk" ? null : p.id }); this.input.focus?.(); cx2.notify(); })
      .child(div().font_semibold().text_color(t.foreground).child(p.label))
      .child(div().flex_1().min_h(0).overflow_hidden().text_size(12.5).text_color(t.muted).child(p.blurb))
      .child(div().text_size(11).text_color(t.accent).child(p.tag));
    const names = draftBlueprints(this.bps ?? []);
    const auto = path === "auto";
    const form = (path === "groomed" || auto) && v_flex().id("draft-pathform").w_full().flex_none().min_h(0).p(12).gap(10).rounded(10).border(1).border_color(t.accent).bg(t.background)
      .child(v_flex().gap(2).child(div().font_semibold().text_color(t.foreground).child(auto ? "Factory handles everything" : "This ticket is already groomed"))
        .child(div().text_size(12).text_color(t.muted).child(auto ? "Describe the goal below. Triage decides by sensible defaults and asks only real product decisions." : "Paste the ticket below, then choose the blueprint. Triage won't ask anything.")))
      .when(!auto, (el) => el.child(h_flex().id("draft-bps").gap(6).flex_wrap().items_center()
        .child(div().text_size(12).text_color(t.muted).child("Blueprint: the default unless you choose"))
        .children(names.map((n) => div().id(`draft-bp-${n}`).px(8).py(2).rounded(5).border(1).text_size(12).cursor_pointer()
          .border_color(d.bp === n ? t.accent : t.border).text_color(d.bp === n ? t.accent : t.muted).when(d.bp === n, (el) => el.bg(`${t.accent}1f`))
          .hover((st) => st.border_color(t.accent)).on_click((_e, cx2) => { patchDraft({ bp: d.bp === n ? null : n }); cx2.notify(); }).child(n)))))
      .child(h_flex().gap(10).items_center()
        .child(h_flex().id("draft-start").px(12).py(6).rounded(6).border(1).border_color(t.accent).bg(this.busy ? t.raised : t.accent).text_color(this.busy ? t.dim : t.background)
          .text_size(12.5).font_semibold().cursor_pointer().hover((st) => st.opacity(0.9)).on_click((_e, cx2) => this.run(path, cx2))
          .child(this.busy === path ? "Starting…" : "Start"))
        .child(div().text_size(12).text_color(t.muted).child("Uses whatever is in the box below.")));
    const start = v_flex().id("draft-start-block").w_full().max_w(780).flex_none().px(20).pt(12).pb(16).gap(10)
      .child(div().text_size(22).font_semibold().text_color(t.foreground).child("What are we building?"))
      .child(div().text_color(t.muted).max_w(520).child("Tell triage about the idea or bug, paste an issue link, or drop a spec. Nothing runs until you push it to the factory."))
      .child(h_flex().id("draft-paths").w_full().flex_none().gap(10).items_start().children(DRAFT_PATHS.map(card)))
      .when(Boolean(form), (el) => el.child(form));

    const focused = this.input.is_focused?.() ?? false;
    const composer = v_flex().id("draft-composer-wrap").flex_none().w_full().px(20).pt(10).pb(14).items_center().on_mouse_down("left", (_e, cx2) => cx2.stop_propagation())
      .child(v_flex().id("draft-composer").w_full().max_w(780).px(12).py(9).gap(6).rounded(12).border(1).border_color(focused ? t.accent : t.border).bg(t.background)
        .child(Textarea.new(this.input).w_full().min_h(42).border_0().bg(t.background).text_size(13.5).text_color(t.foreground))
        .child(h_flex().gap(8).items_center().text_size(12).text_color(t.muted)
          .child(div().id("draft-target").flex_none().px(9).py(1).rounded_full().border(1).border_color(t.border).tooltip("The triage agent starts once you send").child("To: Triage ▾"))
          .child(div().flex_1())
          .child(div().flex_none().text_color(t.dim).child("Enter to send"))
          .child(div().id("draft-send").flex_none().px(12).py(5).rounded(6).border(1).border_color(t.accent).bg(this.busy ? t.raised : t.accent).text_color(this.busy ? t.dim : t.background).font_semibold()
            .cursor_pointer().hover((st) => st.opacity(0.9)).on_click((_e, cx2) => this.run(path ?? "talk", cx2)).child(this.busy ? "Starting…" : "Send"))));
    const chat = v_flex().id("draft-chat").flex_1().min_w_0().min_h(0).h_full()
      .child(banner)
      .child(v_flex().id("draft-scroll").flex_1().min_h(0).overflow_y_scroll().items_center().child(start))
      .child(composer);

    // The run panel in its blank state: every tab says what will fill it.
    const tab = RUN_TABS.some((x) => x.id === this.tab) ? this.tab : "blueprint";
    const skel = (w) => div().h(10).rounded(5).bg(t.raised).w(w);
    const panel = v_flex().id("draft-panel-col").w(380).flex_none().min_h(0).h_full().border_l(1).border_color(t.border).bg(t.background)
      .child(h_flex().id("draft-tabs").flex_none().gap(2).px(10).pt(6).border_b(1).border_color(t.border)
        .children(RUN_TABS.map((x) => div().id(`draft-tab-${x.id}`).px(6).py(6).flex_none().text_size(12).cursor_pointer()
          .text_color(x.id === tab ? t.foreground : t.muted).border_b(2).border_color(x.id === tab ? t.accent : t.background)
          .on_click((_e, cx2) => { this.tab = x.id; cx2.notify(); }).child(x.title))))
      .child(v_flex().id("draft-panel-body").flex_1().min_h(0).overflow_y_scroll().px(14).py(12).gap(12)
        .child(hint(`draft-hint-${tab}`, HINTS[tab]))
        .when(tab === "brief", (el) => el.child(skel(220)).child(skel(360)).child(skel(290)).child(skel(160))));

    return v_flex().id("draft-page").size_full().text_size(13).rounded(10).bg(t.background).border(1).border_color(t.border).overflow_hidden()
      .track_focus(this.handle).on_mouse_down("left", () => this.handle.focus())
      .on_key_down((e, cx2) => { if (e.key === "escape") { this.discard(cx2); cx2.stop_propagation(); } })
      .child(top).child(head)
      .child(h_flex().id("draft-body").flex_1().min_h(0).w_full().child(chat).when(this.panel !== false, (el) => el.child(panel)));
  }
}
