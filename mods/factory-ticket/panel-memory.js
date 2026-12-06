// The run panel's Memory and Sessions tabs as the design draws them (ticket redesign 18): hint cards
// and .layer cards for memory, .srow rows for sessions. The models come from lib/panelmemory.js;
// v2.js's panelView passes in the data and the actions. Herdr elements are single-use: every call builds new ones.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { memoryHint, digestCard, digestLists, policyLine, sessionList, NEW_SESSION_HINT, SESSIONS_EMPTY } from "./lib/panelmemory.js";

const kit = (t, mono) => ({
  // .hint: dashed card of muted small text.
  hint: (id, ...kids) => v_flex().id(id).flex_none().gap(6).px(10).py(8).rounded(8).border(1).border_color(t.border).text_size(12).text_color(t.muted).children(kids),
  // .layer: bordered card, bold title left, dim detail right, then the body.
  layer: (id, title, right, ...kids) => v_flex().id(id).flex_none().gap(4).px(10).py(8).rounded(8).border(1).border_color(t.border).bg(t.surface)
    .child(h_flex().gap(8).items_baseline().child(div().flex_1().min_w_0().text_size(13).font_semibold().text_color(t.foreground).child(title))
      .when(Boolean(right), (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(right))))
    .children(kids),
  p: (text, color) => div().text_size(12.5).text_color(color ?? t.muted).child(text),
  strong: (text) => div().text_color(t.foreground).font_semibold().child(text),
  tbtn: (id, text, on, tone) => div().id(id).flex_none().px(8).py(2).rounded(6).border(1).border_color(tone === "pri" ? t.accent : t.border).text_size(12)
    .text_color(tone === "pri" ? t.accent : t.foreground).cursor_pointer().hover((st) => st.border_color(t.accent)).on_click(on).child(text),
});

// Memory: hint, digest, your answers, repo memory, the search, then the policy hint.
// c: { t, mono, ticket, status, rows, m (the digest answer), v (digestView), editing, busy, hitsEl, searchEl, editorEl, noteEls,
//      onOpen, onEdit, onSave, onCancel, onRebuild, empty }
export function memoryTab(c) {
  const { t, mono } = c, k = kit(t, mono);
  const hint = memoryHint(c.status, c.ticket, c.rows);
  const card = digestCard(c.m?.digest, c.v);
  const lists = digestLists(c.v?.sections);
  const open = c.editing ? [k.tbtn("digest-save", c.busy === "save" ? "Saving…" : "Save", (_e, cx) => c.onSave(cx), "pri"), k.tbtn("digest-cancel", "Cancel", (_e, cx) => c.onCancel(cx))]
    : [...(card.has ? [k.tbtn("digest-open", "Open digest.md", (_e, cx) => c.onOpen(cx))] : []),
      ...(c.sample ? [] : [k.tbtn("digest-edit", "Edit", (_e, cx) => c.onEdit(cx)), k.tbtn("digest-rebuild", c.busy === "rebuild" ? "Rebuilding…" : "Rebuild", (_e, cx) => c.onRebuild(cx))])];
  const list = (items) => items.slice(0, 8).map((x, i) => div().id(`mem-line-${i}`).text_size(12.5).text_color(t.muted).child(`· ${x}`));
  const err = c.m?.error ? [k.p(c.m.error, t.dim)] : !c.m ? [k.p("Reading the digest…", t.dim)] : [];
  return [
    k.hint("mem-hint", k.strong(hint.title), k.p(hint.body), ...(hint.stats ? [k.p(hint.stats)] : [])),
    k.layer("mem-digest", card.title, card.right, k.p(card.body), ...err, ...c.noteEls, ...(c.editing ? [c.editorEl] : []),
      h_flex().id("mem-digest-actions").flex_none().gap(8).children(open)),
    k.layer("mem-answers", "Your answers", String(lists.answers.length),
      ...(lists.answers.length ? list(lists.answers) : [k.p("None yet. What you decide while the ticket runs is kept here, so no agent asks twice.")])),
    k.layer("mem-lessons", "Repo memory", `${lists.lessons.length} lesson${lists.lessons.length === 1 ? "" : "s"}`,
      k.p("Learned from earlier tickets and shared with every ticket in this repo."),
      ...(lists.lessons.length ? list(lists.lessons) : [k.p("Nothing learned for this ticket yet. Lessons from settled tickets appear on Overwatch.", t.dim)])),
    ...(c.searchEl ? [k.layer("mem-search", "Search this ticket", null, c.searchEl, ...c.hitsEl)] : []),
    k.hint("mem-policy", k.strong("Policy, in repo config"), k.p(policyLine(c.status))),
  ];
}

// Sessions: .srow rows (glyph, bold name, small "state · detail", right button), yours badged, then the + Session card.
// c: { t, mono, rows, ticket, status, now, kind, add, close, ownBusy, onOwn, onAttach, onWake, onReplay }
export function sessionsTab(c) {
  const { t } = c, k = kit(t, c.mono);
  const list = sessionList({ rows: c.rows, ticket: c.ticket, status: c.status, now: c.now, kind: c.kind });
  const gc = { live: t.accent, asleep: t.dim, asks: t.blocked, ended: t.done, parked: t.ansi1 };
  const row = (x) => h_flex().id(`sess-${x.id}`).flex_none().gap(8).px(8).py(5).rounded(7).items_start().text_size(13)
    .when(x.own, (el) => el.bg(t.hover))
    .child(div().w(18).flex_none().text_center().text_color(gc[x.state]).child(x.glyph))
    .child(v_flex().flex_1().min_w_0()
      .child(h_flex().gap(6).items_center().child(div().truncate().font_semibold().text_color(t.foreground).child(x.name))
        .when(Boolean(x.badge), (el) => el.child(div().flex_none().px(5).rounded(4).text_size(10.5).border(1).border_color(t.accent).text_color(t.accent).child(x.badge))))
      .child(div().text_size(11.5).text_color(t.muted).child(x.sub)))
    .when(Boolean(x.button), (el) => el.child(k.tbtn(`sess-btn-${x.id}`, x.button, () => (x.button === "Attach" ? c.onAttach(x) : x.button === "Wake" ? c.onWake(x) : c.onReplay(x)))));
  const factory = list.filter((x) => !x.own), mine = list.filter((x) => x.own);
  const lbl = (text, right) => h_flex().gap(8).text_size(11).text_color(t.dim).child(div().flex_1().child(text.toUpperCase())).when(Boolean(right), (el) => el.child(div().text_size(11.5).child(right)));
  return [
    v_flex().id("sess-factory").flex_none().gap(2).child(lbl("Factory sessions", factory.length ? String(factory.length) : null))
      .children(factory.length ? factory.map(row) : [div().id("sess-none").px(8).py(4).text_size(12).text_color(t.dim).child(SESSIONS_EMPTY)]),
    v_flex().id("sess-yours").flex_none().gap(2).child(lbl("Your sessions", String(mine.length)))
      .children(mine.length ? mine.map(row) : [div().id("sess-yours-none").px(8).text_size(12).text_color(t.dim).child("None yet.")]),
    h_flex().id("sess-actions").flex_none().gap(8)
      .when(Boolean(c.add), (el) => el.child(k.tbtn("sess-new", c.ownBusy === "open" ? "Starting…" : c.add.label, (_e, cx) => c.onOwn(c.add, cx), "pri")))
      .when(c.close?.action === "close", (el) => el.child(k.tbtn("sess-close", c.ownBusy === "close" ? "Closing…" : c.close.label, (_e, cx) => c.onOwn(c.close, cx)))),
    k.hint("sess-hint", k.strong("+ Session"), k.p(NEW_SESSION_HINT)),
  ];
}
