// The run panel's Blueprint tab, as the prototype draws it (docs/prototypes/ticket-v2 bpPanel): a small
// label, stage rows, a parallel group as a bracket with a card per sub-step, the end step.
// Rows come from lib/panelblueprint.js. Elements are single-use in Herdr: everything is built per call.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { blueprintRows, GLYPH } from "./lib/panelblueprint.js";

export function blueprintStages({ t, mono, run, ticket, page, cx }) {
  const { head, rows } = blueprintRows({ strip: run.strip, lanes: run.grouped ? run.lanes : [], kind: run.kind, ticket });
  const askC = run.askC;
  const C = { done: t.done, now: t.accent, ask: askC, park: t.ansi1, todo: t.dim };
  const soft = { now: `${t.accent}1f`, ask: `${askC}17`, park: `${t.ansi1}1a` };
  const glyph = (state) => div().w(18).flex_none().text_center().text_color(C[state]).child(GLYPH[state]);
  const body = (r, size) => v_flex().flex_1().min_w_0()
    .child(div().text_size(size).text_color(r.state === "todo" ? t.dim : t.foreground).when(r.state !== "todo" && size > 12.5, (el) => el.font_semibold()).child(r.name))
    .when(Boolean(r.sub), (el) => el.child(div().text_size(11.5).text_color(t.muted).child(r.sub)));
  const time = (r, size = 11.5) => div().flex_none().text_size(size).text_color(t.dim).child(r.time ?? "");
  const stage = (r, i) => h_flex().id(`bp-stage-${i}`).gap(8).px(8).py(6).rounded(7).items_start()
    .when(Boolean(soft[r.state]), (el) => el.bg(soft[r.state]))
    .child(glyph(r.state)).child(body(r, 13)).child(time(r));
  const sub = (r, gi, k) => {
    const on = page.bpSel === r.id;
    const edge = on ? t.accent : r.state === "ask" ? askC : r.state === "park" ? t.ansi1 : t.border;
    return h_flex().id(`bp-sub-${gi}-${k}`).gap(8).px(8).py(6).rounded(7).border(1).border_color(edge).bg(t.surface).items_start().cursor_pointer()
      .hover((st) => st.border_color(t.accent)).tooltip(`${r.id}: select`)
      .on_click((_e, c) => { page.bpSel = page.bpSel === r.id ? null : r.id; c.notify(); })
      .child(glyph(r.state)).child(body({ ...r, name: r.name }, 12.5)).child(time(r, 11));
  };
  const out = [];
  rows.forEach((r, i) => {
    if (r.type === "stage") out.push(stage(r, i));
    else if (r.type === "group") out.push(v_flex().id(`bp-par-${i}`).ml(17).pl(10).gap(3).border_l(2).border_color(t.accent)
      .child(div().text_size(11).text_color(t.accent).child(`∥ ${r.label}`))
      .children(r.subs.map((x, k) => sub(x, i, k))));
    else out.push(div().id(`bp-after-${i}`).ml(17).pl(10).text_size(11).text_color(t.dim).child(r.text));
  });
  return v_flex().id("run-stages").gap(3)
    .child(h_flex().gap(8).items_center().text_size(11).text_color(t.dim).child(div().flex_1().child(head.text.toUpperCase()))
      .when(Boolean(head.right), (el) => el.child(div().text_size(11.5).text_color(t.muted).child(head.right))))
    .children(out.length ? out : [div().id("stages-empty").text_size(12).text_color(t.dim).child("No stages yet.")]);
}
