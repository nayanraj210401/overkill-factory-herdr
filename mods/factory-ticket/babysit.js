// The V2 Ticket page for a watched PR and its review rounds (docs prototype state 8): the chat's dashed rows, the round card,
// the escalation's Your move card, and the PR tab, Memory layer and budget line. What each says is lib/ticketbs.js's.
// Elements have one parent in Herdr, so every function here builds fresh ones per call.
// `c`: { t (theme), mono, ticket, v (bsView), askC, files } and the page's callbacks `cb`:
//   { busy, pick, setPick(n, cx), input() (builds the answer box), answer(option, cx), correct(row, cx), file(name, cx), open(url) }.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { bsFlow, bsMove, bsFacts, BS_WHO, bsAwayRule, bsVerdicts } from "./lib/ticketbs.js";

const lbl = (t, text, right) => h_flex().gap(8).items_center().text_size(10.5).text_color(t.dim)
  .child(div().flex_1().child(text.toUpperCase())).when(Boolean(right), (el) => el.child(div().text_size(11.5).text_color(t.muted).child(right)));
const hint = (t, id, ...kids) => v_flex().id(id).flex_none().gap(6).px(10).py(8).rounded(8).border(1).border_dashed().border_color(t.border).text_size(12).text_color(t.muted).children(kids);
const verdictC = (c, cls) => (cls === "fix" ? c.t.done : cls === "push" ? c.t.working : cls === "esc" ? c.askC : c.t.dim);
const GLYPH = { judging: "○", fixing: "●", fixed: "✓", replying: "○", replied: "✓", "needs-you": "?" };

const link = (c, cb, id, text, name) => div().id(id).flex_none().font_family(c.mono).text_size(12).text_color(c.t.accent).cursor_pointer()
  .hover((st) => st.text_color(c.t.foreground)).tooltip(`${name}: open it`).on_click((_e, cx) => cb.file(name, cx)).child(text);

const tag = (c, text, color) => div().flex_none().px(5).rounded(4).border(1).border_color(color).text_size(10.5).text_color(color).font_semibold().child(String(text).toUpperCase());

// The round card: each comment with its verdict, place, text, who decided it and where it stands.
export function roundCard(c, cb, file) {
  const { t, v } = c;
  const word = (r) => (r.verdict === "pushback" ? "push back" : r.word);
  const row = (r, i) => v_flex().id(`bs-c-${r.id}`).gap(2).py(6).border_t(1).border_color(t.border)
    .child(h_flex().gap(6).items_center().child(tag(c, word(r), verdictC(c, r.cls)))
      .when(Boolean(r.where), (el) => el.child(div().min_w_0().truncate().font_family(c.mono).text_size(12).text_color(t.accent).child(r.where))))
    .child(h_flex().gap(6).items_baseline().child(div().min_w_0().text_color(t.foreground).child(`“${r.body}”`))
      .when(Boolean(r.author), (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(`@${r.author}`))))
    .child(div().text_size(11.5).text_color(r.needsYou ? c.askC : t.dim).child(`${r.by ? `decided by ${r.by} · ` : ""}${GLYPH[r.state] ?? "·"} ${r.status}`));
  return v_flex().id("bs-round").w_full().flex_none().rounded(9).border(1).border_color(t.border).bg(t.background).overflow_hidden()
    .child(h_flex().gap(8).px(12).py(7).items_center().border_b(1).border_color(t.border).text_size(12).text_color(t.muted)
      .child(div().font_semibold().text_color(t.foreground).child(`Review round ${v.n}`))
      .when(Boolean(file), (el) => el.child(link(c, cb, "bs-round-file", file, file)))
      .child(div().flex_1())
      .child(div().text_color(t.dim).child(`${v.authors.map((a) => `@${a}`).join(", ") || "reviewer"} · ${v.rows.length} comment${v.rows.length === 1 ? "" : "s"}`)))
    .child(v_flex().px(12).pb(2).text_size(13).children(v.rows.map(row)));
}

// The chat's rows after the transcript. `autoRow(id, who, bold, rest, time)` is the page's dashed row.
export function flowRows(c, cb, autoRow) {
  const { t } = c;
  const rows = bsFlow(c.ticket, c.v, { files: c.files });
  return rows.map((r, i) => {
    const id = `bs-${i}`;
    if (r.kind === "sys") return h_flex().id(id).w_full().gap(10).items_center().text_size(11.5).text_color(t.dim)
      .child(div().flex_1().h(1).border_t(1).border_dashed().border_color(t.border)).child(div().max_w(560).text_center().child(r.text))
      .child(div().flex_1().h(1).border_t(1).border_dashed().border_color(t.border));
    if (r.kind === "card") return roundCard(c, cb, r.file);
    const el = autoRow(id, r.who, r.bold, r.rest, null);
    if (r.kind === "away") return el.child(div().id(`${id}-fix`).flex_none().px(8).py(2).rounded(5).border(1).border_color(cb.busy ? t.border : t.accent).text_size(12)
      .text_color(cb.busy ? t.dim : t.accent).when(!cb.busy, (e) => e.cursor_pointer().hover((st) => st.opacity(0.85)).on_click((_e, cx) => cb.correct(r.fix, cx)))
      .tooltip(`factory label ${c.ticket.id} ${r.fix.args[2]} fix: your verdict wins, the babysitter does it as a fix in the next round, and it counts toward the agreement`)
      .child(cb.busy === "correct" ? "Correcting…" : "Correct it"));
    if (r.file) return el.child(link(c, cb, `${id}-file`, r.file, r.file));
    return el;
  });
}

// The Your move card for an escalation, or null. Two options and a text box; each option runs `factory label`, the box adds `factory msg`.
export function moveCard(c, cb) {
  const { t } = c;
  const m = bsMove(c.ticket, c.v);
  if (!m) return null;
  const kbd = (n) => div().w(20).h(18).flex_none().flex().items_center().justify_center().rounded(3).border(1).border_color(t.border).text_size(11).font_family(c.mono).text_color(t.dim).child(String(n));
  const on = !cb.busy;
  return v_flex().id("bs-move").w_full().flex_none().p(14).px(16).gap(10).rounded(11).border(1).border_color(c.askC).bg(t.surface)
    .child(h_flex().gap(10).items_center()
      .child(div().flex_none().px(6).rounded(5).border(1).border_color(c.askC).text_size(11).text_color(c.askC).font_semibold().child("YOUR MOVE"))
      .child(div().flex_1().min_w_0().font_semibold().text_size(14).text_color(t.foreground).child(m.title)))
    .child(div().text_color(t.muted).child(m.why))
    .when(m.more > 0, (el) => el.child(div().text_size(12).text_color(t.dim).child(`${m.more} more after this one.`)))
    .children(m.options.map((o) => h_flex().id(`bs-opt-${o.n}`).gap(8).px(9).py(7).rounded(6).border(1).items_start().cursor_pointer()
      .border_color(cb.pick === o.n ? c.askC : t.border).when(cb.pick === o.n, (el) => el.bg(`${c.askC}22`))
      .hover((st) => st.border_color(c.askC)).on_click((_e, cx) => cb.setPick(cb.pick === o.n ? null : o.n, cx))
      .child(kbd(o.n))
      .child(v_flex().flex_1().min_w_0().child(div().text_color(t.foreground).child(o.label)).child(div().text_size(12).text_color(t.muted).child(o.detail)))))
    .child(h_flex().gap(8).items_center()
      .child(cb.input?.() ?? div().flex_1())
      .child(div().id("bs-answer").flex_none().px(12).py(6).rounded(6).border(1).border_color(on ? c.askC : t.border).text_color(on ? c.askC : t.dim).text_size(12.5)
        .when(on, (el) => el.cursor_pointer().hover((st) => st.opacity(0.85)).on_click((_e, cx) => cb.answer(m, cx)))
        .tooltip(`factory label ${c.ticket.id} C${m.comment.id} <your pick>, then your words as a note (factory msg)`)
        .child(cb.busy === "answer" ? "Sending…" : "Answer & continue")))
    .child(div().text_size(12).text_color(t.dim).child(m.next));
}

// The PR tab: the pull request, what the daemon watches, the round, who decides.
export function prTab(c, cb, now = Date.now()) {
  const { t, v } = c;
  const f = bsFacts(c.ticket, v, now);
  const kv = (id, a, b) => h_flex().id(id).gap(8).text_size(12.5).text_color(t.muted).child(div().w(86).flex_none().child(a)).child(div().flex_1().min_w_0().text_color(t.foreground).child(b));
  return [
    v_flex().id("bs-pr").gap(2).child(lbl(t, "Pull request", f.state)).child(div().font_semibold().text_color(t.foreground).child(`PR #${f.number}`))
      .child(div().text_size(12).text_color(t.dim).child(c.ticket.title))
      .when(Boolean(f.url), (el) => el.child(div().id("bs-pr-url").text_size(12).text_color(t.accent).cursor_pointer().tooltip(f.url).on_click(() => cb.open(f.url)).child("open on GitHub ↗"))),
    v_flex().id("bs-watch").gap(3).child(lbl(t, "Watched by the daemon", f.watched ? "● live" : "not watched"))
      .child(kv("bs-w-checked", "Last checked", f.checked ? `${f.checked}` : "not checked yet"))
      .when(Boolean(f.ci), (el) => el.child(kv("bs-w-ci", "CI", f.ci)))
      .when(Boolean(f.review), (el) => el.child(kv("bs-w-review", "Review", f.review)))
      .child(div().text_size(12).text_color(t.dim).child("Merged or closed on GitHub: the ticket settles by itself. A new comment from someone else opens a review round.")),
    v_flex().id("bs-rounds").gap(6).child(lbl(t, "Review rounds", v.round ? `round ${v.n}` : "none"))
      .child(v.round ? roundCard(c, cb, c.files[`REVIEW-ROUND-${v.n}.md`] != null ? `REVIEW-ROUND-${v.n}.md` : null) : div().id("bs-rounds-none").text_size(12).text_color(t.dim).child("No comments yet. When someone else comments, the daemon opens a round here.")),
    hint(t, "bs-who", div().text_color(t.foreground).font_semibold().child("Who decides"), div().child(BS_WHO), div().child(bsAwayRule(v.round))),
  ];
}

// The Memory tab's extra layer, or null when ticket.round has no agreement to read.
export function verdictsLayer(c) {
  const { t } = c;
  const a = bsVerdicts(c.ticket);
  if (!a) return null;
  return v_flex().id("bs-verdicts").flex_none().gap(4).px(10).py(8).rounded(8).border(1).border_color(t.border).bg(t.surface)
    .child(h_flex().gap(8).items_baseline().child(div().flex_1().min_w_0().text_size(13).font_semibold().text_color(t.foreground).child("Your review verdicts"))
      .child(div().flex_none().text_size(11.5).text_color(t.dim).child(String(a.count))))
    .child(div().text_size(12.5).text_color(t.muted).child(a.text));
}

// The budget card's open detail: the round's tokens against review.round_budget. null without both.
export function roundBudgetRows(c, b) {
  const { t } = c;
  if (!b) return [];
  const col = b.level === "out" ? t.blocked : b.level === "warn" ? t.working : t.muted;
  return [lbl(t, "Review round", "review.round_budget"),
    h_flex().id("bs-budget-row").gap(8).items_center().text_size(12).text_color(t.muted)
      .child(div().flex_1().min_w_0().truncate().child(`babysitter · round ${b.n}`))
      .child(div().w(90).h(4).flex_none().rounded(2).bg(t.border).child(div().h(4).w(`${(b.fill * 100).toFixed(0)}%`).rounded(2).bg(col)))
      .child(div().flex_none().text_color(t.dim).child(b.right)),
    div().id("bs-budget-note").text_size(12).text_color(t.dim).child("A round has its own token cap, so one noisy review cannot spend the ticket. It counts toward this ticket's budget too.")];
}
