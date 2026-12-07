// The V2 Ticket page for a peer review (docs prototype state 7): header chips and strip, the intake rows
// and findings card in the chat, the Your move cards, the review budget card, and the PR, Findings and
// Changes tabs. What each says is lib/ticketreview.js's. Elements have one parent in Herdr, so every function
// here builds fresh ones per call. `ctx`: { t, mono, ticket, pr, rstate, askC } and the page's callbacks.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { reviewChips, reviewStages, reviewStageRows, reviewTitle, intakeRows, findingRows, droppedRows, reviewMove, fitRows, prFacts, changedFiles, reviewBudget, SUBMIT_TIP } from "./lib/ticketreview.js";
import { ago } from "./lib/model.js";

const tone = (c, k) => (k === "bad" ? c.t.ansi1 : k === "warn" ? c.t.working : null);
const sevC = (t, s) => (s === "blocker" ? t.ansi1 : s === "major" ? t.working : s === "minor" ? t.accent : t.dim);
const lbl = (t, text, right) => h_flex().gap(8).items_center().text_size(10.5).text_color(t.dim)
  .child(div().flex_1().child(text.toUpperCase())).when(Boolean(right), (el) => el.child(div().text_size(11.5).text_color(t.muted).child(right)));
const note = (t, id, text) => div().id(id).text_size(12).text_color(t.dim).child(text);
const hint = (t, id, text) => div().id(id).flex_none().px(10).py(8).rounded(8).border(1).border_dashed().border_color(t.border).text_size(12).text_color(t.muted).child(text);

// The bar: filled to used/limit, with the estimate's tick. `mini`: the header chip's small one.
export const reviewBar = (t, b, w, h) => {
  const c = b.level === "out" ? t.blocked : b.level === "warn" ? t.working : h === 4 ? t.muted : t.accent;
  return div().relative().w(w).h(h).flex_none().rounded(3).bg(t.border)
    .child(div().h(h).w(`${(b.fill * 100).toFixed(1)}%`).rounded(3).bg(c))
    .when(h > 4, (el) => el.child(div().absolute().top(-2).left(`${b.tick * 100}%`).w(1).h(h + 4).bg(t.dim)));
};

// ── header ──────────────────────────────────────────────────────────────
export function headTitle(c) {
  const x = reviewTitle(c.ticket, c.pr);
  return div().id("title-text").min_w_0().text_size(16).font_semibold().text_color(c.t.foreground)
    .child(h_flex().items_start().gap(6).child(div().flex_none().text_color(c.t.dim).child(x.id)).child(div().id("title-full").flex_1().min_w_0().tooltip(x.text).child(x.text)));
}

export function headChips(c, openBudget) {
  const { t } = c;
  return h_flex().id("chips").gap(6).flex_wrap().items_center().children(reviewChips(c.ticket, c.pr, c.rstate).map((x) => {
    const k = tone(c, x.tone);
    const el = h_flex().id(`chip-${x.id}`).gap(4).px(8).py(2).rounded(5).border(1).text_size(11.5).items_center()
      .border_color(k ?? t.border).text_color(k ?? t.muted)
      .when(Boolean(x.tip), (e) => e.tooltip(x.tip))
      .when(Boolean(x.label), (e) => e.child(div().child(x.label)))
      .child(div().text_color(k ?? t.foreground).child(x.value));
    if (!x.bud) return el;
    return el.cursor_pointer().hover((st) => st.border_color(t.accent)).tooltip("Review budget: open the run panel with its details")
      .on_click((_e, cx) => openBudget(cx)).child(reviewBar(t, x.bud, 46, 4));
  }));
}

// Prep Story Review Verify Post, then Submit · you.
export function headStrip(c) {
  const { t } = c;
  const rows = reviewStages(c.bp, c.rstate, c.ticket.stage ?? null);
  return h_flex().id("strip").gap(4).flex_wrap().items_center().text_size(12).children(rows.flatMap((s, i) => {
    const col = s.state === "now" ? t.accent : s.state === "you" ? c.askC : s.state === "park" ? t.blocked : s.state === "done" ? t.muted : t.dim;
    const tint = s.state === "now" ? `${t.accent}1f` : s.state === "you" ? `${c.askC}17` : null;
    const pill = h_flex().id(`st-${i}`).flex_none().gap(5).px(9).py(2).rounded(999).border(1).items_center().text_color(col)
      .border_color(["now", "you", "park"].includes(s.state) ? col : t.background).when(Boolean(tint), (el) => el.bg(tint))
      .when(Boolean(s.tip), (el) => el.tooltip(s.tip))
      .when(s.state === "done", (el) => el.child(div().flex_none().text_size(12).text_color(t.done).child("✓")))
      .when(s.state === "now", (el) => el.child(div().size(7).flex_none().rounded_full().bg(col).loop("opacity", { from: 1, to: 0.3, period: 1400 })))
      .when(s.state === "park", (el) => el.child(div().flex_none().child("⏸")))
      .when(s.state === "you", (el) => el.child(div().flex_none().child("◯")))
      .child(div().child(s.name));
    return [...(i > 0 ? [div().id(`st-${i}-ar`).flex_none().text_color(t.border).child("›")] : []), pill];
  }));
}

// ── chat ────────────────────────────────────────────────────────────────
// The intake rows before the first message.
export function headRows(c, autoRow) {
  const { t } = c;
  return intakeRows(c.ticket, c.pr, c.rstate).map((r, i) => (r.kind === "sys"
    ? h_flex().id(`rv-sys-${i}`).w_full().gap(10).items_center().text_size(11.5).text_color(t.dim)
      .child(div().flex_1().h(1).border_t(1).border_dashed().border_color(t.border)).child(div().max_w(560).text_center().child(r.text))
      .child(div().flex_1().h(1).border_t(1).border_dashed().border_color(t.border))
    : autoRow(`rv-auto-${i}`, r.who, r.bold, r.rest, null)));
}

const sevTag = (t, s) => div().flex_none().px(5).rounded(4).border(1).border_color(sevC(t, s)).text_size(10.5).text_color(sevC(t, s)).font_semibold().child(String(s).toUpperCase());

export function findingsCard(c) {
  const { t, mono } = c;
  const rows = findingRows(c.pr), dropped = droppedRows(c.pr);
  if (!rows.length && !c.pr?.verdict) return null;
  const word = c.pr?.verdict ? ({ "request-changes": "Request changes", comment: "Comment", approve: "Approve" })[c.pr.verdict] : null;
  const find = (f, i) => v_flex().id(`rv-f-${i}`).gap(2).py(6).border_t(1).border_color(t.border)
    .child(h_flex().gap(6).items_center().child(sevTag(t, f.sev)).when(Boolean(f.where), (el) => el.child(div().min_w_0().truncate().font_family(mono).text_size(12).text_color(t.accent).child(f.where)))
      .when(f.old, (el) => el.child(div().text_size(11).text_color(t.dim).child("already there")))
      .when(Boolean(f.vote === "split"), (el) => el.child(div().text_size(11).text_color(t.dim).child("verify was split"))))
    .child(div().text_color(t.foreground).child(f.text))
    .when(Boolean(f.evidence), (el) => el.child(div().text_size(11.5).text_color(t.dim).child(`evidence: ${f.evidence}`)));
  return v_flex().id("rv-findings").w_full().flex_none().rounded(9).border(1).border_color(t.border).bg(t.background).overflow_hidden()
    .child(h_flex().gap(8).px(12).py(7).items_center().border_b(1).border_color(t.border).text_size(12).text_color(t.muted)
      .child(div().font_semibold().text_color(t.foreground).child("Review")).child(div().child(word ? `verdict: ${word}` : "no verdict yet"))
      .child(div().flex_1()).child(div().text_color(t.dim).child(`${rows.length} finding${rows.length === 1 ? "" : "s"}`)))
    .child(v_flex().px(12).pb(4).text_size(13)
      .when(Boolean(c.pr?.summary), (el) => el.child(div().py(6).text_color(t.muted).child(c.pr.summary)))
      .children(rows.map(find))
      .when(!rows.length, (el) => el.child(div().py(6).text_color(t.muted).child("No findings.")))
      .when(dropped.length > 0, (el) => el.child(v_flex().id("rv-dropped").gap(2).pt(6).border_t(1).border_color(t.border)
        .child(lbl(t, "Dropped by verify", String(dropped.length)))
        .children(dropped.map((f, i) => div().id(`rv-d-${i}`).text_size(12).text_color(t.dim).child(`${f.sev} ${f.where ?? ""} ${f.text}${f.why ? ` · ${f.why}` : ""}`)))))
      .child(div().py(6).text_size(11.5).text_color(t.dim).child("The full record, noise included, stays in REVIEW-DRAFT.md.")));
}

// The Your move card for this state, or null.
export function moveCard(c, cb) {
  const { t } = c;
  const m = reviewMove(c.ticket, c.pr, c.rstate, { live: Boolean(c.ticket.terminal) });
  if (!m) return null;
  const btn = (b) => {
    const on = b.enabled && !cb.busy;
    const primary = b.tone === "primary";
    return h_flex().id(`rv-btn-${b.id}`).flex_none().gap(6).px(11).py(6).rounded(6).border(1).items_center().text_size(12.5)
      .border_color(primary && on ? t.accent : t.border).bg(primary && on ? t.accent : t.background)
      .text_color(!on ? t.dim : primary ? t.background : t.foreground)
      .when(on, (el) => el.cursor_pointer().hover((st) => st.opacity(0.9)).on_click((_e, cx) => cb.press(b, cx)))
      .tooltip(b.tip).child(cb.busy === b.id ? "Starting…" : b.label)
      .when(Boolean(b.key), (el) => el.child(div().text_size(11).text_color(t.dim).child(b.key)));
  };
  return v_flex().id("your-move").w_full().flex_none().p(14).px(16).gap(10).rounded(11).border(1).border_color(c.askC).bg(t.surface)
    .child(h_flex().gap(10).items_center()
      .child(div().flex_none().px(6).rounded(5).border(1).border_color(c.askC).text_size(11).text_color(c.askC).font_semibold().child("YOUR MOVE"))
      .child(div().flex_1().min_w_0().font_semibold().text_size(14).text_color(t.foreground).child(m.title)))
    .child(div().text_color(t.muted).child(m.why))
    .when(Boolean(m.rules?.length), (el) => el.child(h_flex().gap(14).flex_wrap().children(m.rules.map((r, i) => h_flex().id(`rv-rule-${i}`).gap(6).text_size(12.5).text_color(t.muted)
      .child(div().flex_none().text_color(r.ok ? t.done : t.ansi1).child(r.ok ? "✓" : "✗")).child(div().child(r.text))))))
    .child(h_flex().id("rv-actions").gap(8).flex_wrap().children(m.buttons.map(btn)))
    .child(div().text_size(12).text_color(t.dim).child(m.next));
}

// ── run panel ───────────────────────────────────────────────────────────
// The review budget card above the tabs: tokens only, the bar against review.budget.per_pr, a tick at the estimate,
// and (open) whether it fits and how this differs from a ticket's budget.
export function budgetCard(c, open, toggle) {
  const { t } = c;
  const b = reviewBudget(c.pr, c.ticket, c.rstate);
  if (!b) return null;
  const fit = fitRows(c.pr);
  const col = b.level === "out" ? t.blocked : b.level === "warn" ? t.working : t.muted;
  const row = (r, i) => h_flex().id(`rv-fit-${i}`).gap(8).items_baseline().text_size(12).text_color(t.muted)
    .child(div().w(14).flex_none().text_color(r.ok ? t.done : t.ansi1).child(r.ok ? "✓" : "✗"))
    .child(div().flex_1().min_w_0().child(r.name)).child(div().flex_none().text_color(t.dim).child(`${r.left != null ? `${compactK(r.left)} left` : ""}`))
    .child(div().flex_none().w(84).text_right().text_color(t.ansi1).child(r.text));
  const kv = (id, a, b2) => v_flex().id(id).w_full().text_size(12).text_color(t.muted).child(div().child(a)).child(div().w_full().text_color(t.foreground).child(b2));
  return v_flex().id("budget-card").flex_none().px(14).py(8).gap(5).border_b(1).border_color(t.border).bg(t.background)
    .child(v_flex().id("budget-head").gap(5).cursor_pointer().on_click((_e, cx) => toggle(cx))
      .child(h_flex().gap(8).items_baseline().text_size(12).text_color(t.muted)
        .child(div().font_semibold().text_color(t.foreground).child("Review budget"))
        .child(div().flex_none().px(5).rounded(4).border(1).border_color(t.accent).text_size(10.5).text_color(t.accent).child("PER PR"))
        .child(div().flex_1().min_w_0().truncate().text_right().text_color(col).child(b.right))
        .child(div().flex_none().text_color(t.dim).child(open ? "▾" : "▸")))
      .child(reviewBar(t, b, "100%", 6))
      .child(h_flex().gap(8).text_size(12).text_color(t.muted).child(div().flex_1().min_w_0().truncate().child(b.left)).child(div().flex_none().child("tick = estimate"))))
    .when(b.unfit && !open, (el) => el.child(div().id("budget-note").text_size(12).text_color(t.muted).pl(8).border_l(2).border_color(t.working)
      .child("Nothing starts on its own while it does not fit. Run it anyway, or wait for the reset.")))
    .when(open, (el) => el.child(v_flex().id("budget-detail").max_h(260).overflow_y_scroll().gap(6).mt(4).pt(8).border_t(1).border_color(t.border).border_dashed()
      .child(lbl(t, "Does it fit?", `estimate ${compactK(b.estimate)}`))
      .children(fit.rows.map(row))
      .child(note(t, "rv-fit-note", fit.note))
      .child(lbl(t, "Not like a ticket budget"))
      .child(kv("rv-nb-1", "Limit", "review.budget.per_pr: this PR only. The review ticket's own token budget is set to it."))
      .child(kv("rv-nb-2", "Checked", "before it starts: with review.auto_start the daemon starts only a PR that fits."))
      .child(kv("rv-nb-3", "Run it anyway", "factory review run … --anyway skips the day's and the plan's budget hold."))));
}
const compactK = (n) => (n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n)));

// Blueprint tab: the stages, then the line about Submit.
export function stagesTab(c, bp) {
  const { t } = c;
  const C = { done: t.done, now: t.accent, you: c.askC, park: t.blocked, todo: t.dim };
  const G = { done: "✓", now: "●", you: "◯", park: "⏸", todo: "○" };
  const rows = reviewStageRows(bp, c.rstate, c.ticket.stage ?? null);
  return [hint(t, "rv-bp-hint", "The PR is the brief: nothing to groom or interview. These stages come from the blueprint and run in a read-only worktree."),
    ...rows.map((r, i) => h_flex().id(`rv-stage-${i}`).gap(8).px(8).py(6).rounded(7).items_start()
      .when(r.state === "now", (el) => el.bg(`${t.accent}1f`)).when(r.state === "you", (el) => el.bg(`${c.askC}17`))
      .child(div().w(18).flex_none().text_center().text_color(C[r.state]).child(G[r.state]))
      .child(v_flex().flex_1().min_w_0().child(div().text_color(r.state === "todo" ? t.dim : t.foreground).font_semibold().child(r.name))
        .when(Boolean(r.sub), (el) => el.child(div().text_size(11.5).text_color(t.muted).child(r.sub))))),
    note(t, "rv-bp-submit", SUBMIT_TIP)];
}

// The PR tab: who, what it says, the risk and what the level means.
export function prTab(c, intake) {
  const { t } = c;
  const f = prFacts(c.pr, intake);
  if (!f) return [hint(t, "rv-pr-none", "This PR is no longer in reviews.json: the daemon only lists PRs still waiting on you. The ticket keeps its files.")];
  return [
    v_flex().id("rv-pr-head").gap(2).child(lbl(t, "Pull request")).child(div().font_semibold().text_color(t.foreground).child(f.title))
      .child(div().text_size(12).text_color(t.dim).child(`${f.author} · first seen ${ago(f.seen)}`))
      .when(Boolean(f.url), (el) => el.child(div().id("rv-pr-url").text_size(12).text_color(t.accent).cursor_pointer().tooltip(f.url).on_click(() => c.open(f.url)).child("open on GitHub ↗"))),
    v_flex().id("rv-pr-desc").gap(2).child(lbl(t, "Author's description"))
      .child(div().text_size(12.5).text_color(f.desc ? t.muted : t.dim).child(f.desc ?? "None in INTENT.md.")),
    v_flex().id("rv-pr-risk").gap(3).child(lbl(t, "Risk", `${f.risk.score} · ${f.risk.level}`))
      .children(f.risk.reasons.length ? f.risk.reasons.map((r, i) => div().id(`rv-reason-${i}`).text_size(12.5).text_color(t.muted).child(r)) : [note(t, "rv-no-reasons", "The daemon listed no reasons.")])
      .children(f.checks.map((k, i) => h_flex().id(`rv-check-${i}`).gap(8).text_size(12.5).text_color(t.muted)
        .child(div().w(14).flex_none().text_color(k.ok ? t.done : t.ansi1).child(k.ok ? "✓" : "✗")).child(div().child(`${k.name}${k.detail ? ` · ${k.detail}` : ""}`)))),
    v_flex().id("rv-pr-level").gap(2).child(lbl(t, `What ${f.risk.level} risk means`)).child(div().text_size(12.5).text_color(t.muted).child(f.meaning)),
  ];
}

// The Findings tab.
export function findingsTab(c) {
  const { t, mono } = c;
  if (c.rstate === "queued") return [hint(t, "rv-fnd-none", "No findings yet. The reviewer has not started.")];
  const rows = findingRows(c.pr), dropped = droppedRows(c.pr);
  if (!rows.length && c.rstate === "working") return [hint(t, "rv-fnd-wait", "The findings appear here when the post stage writes review.json. The reviewer's draft is not published until then.")];
  const one = (f, i, dim) => v_flex().id(`rv-ft-${dim ? "d" : "f"}${i}`).gap(2).py(6).border_t(1).border_color(t.border).when(dim, (el) => el.opacity(0.65))
    .child(h_flex().gap(6).items_center().child(sevTag(t, f.sev)).when(Boolean(f.where), (el) => el.child(div().min_w_0().truncate().font_family(mono).text_size(12).text_color(t.accent).child(f.where))))
    .child(div().text_size(12.5).text_color(t.foreground).child(f.text))
    .when(Boolean(f.evidence ?? f.why), (el) => el.child(div().text_size(11.5).text_color(t.dim).child(`${dim ? "dropped" : "evidence"}: ${f.evidence ?? f.why}`)));
  return [lbl(t, "Will be posted", String(rows.length)), ...rows.map((f, i) => one(f, i, false)),
    ...(rows.length ? [] : [note(t, "rv-fnd-empty", "No findings.")]),
    ...(dropped.length ? [lbl(t, "Dropped by verify", String(dropped.length)), ...dropped.map((f, i) => one(f, i, true))] : []),
    note(t, "rv-fnd-note", "Noise never reaches GitHub. REVIEW-DRAFT.md keeps the full record.")];
}

// The Changes tab: the PR's files (read-only), with how many findings name each.
export function changesTabRv(c, diff, onFile) {
  const { t, mono } = c;
  if (c.rstate === "queued") return [hint(t, "rv-chg-none", `${c.ticket.title.split(":")[0]} has not started; no worktree yet.`)];
  if (!diff) return [hint(t, "rv-chg-wait", "Reading the diff…")];
  if (diff.error) return [hint(t, "rv-chg-err", diff.error)];
  const files = changedFiles(diff, c.pr);
  return [lbl(t, "Files in the PR", String(files.length)),
    v_flex().id("rv-files").gap(1).children(files.map((f, i) => h_flex().id(`rv-file-${i}`).gap(8).px(6).py(3).rounded(5).items_center().font_family(mono).text_size(12).cursor_pointer()
      .hover((st) => st.bg(t.hover)).tooltip(`${f.path}: open it`).on_click((_e, cx) => onFile(f.path, cx))
      .child(div().w(10).flex_none().text_color(f.status === "A" ? t.done : t.accent).child(f.status ?? "M"))
      .child(div().flex_1().min_w_0().truncate().text_color(t.foreground).child(f.path))
      .when(f.findings > 0, (el) => el.child(div().flex_none().text_size(11.5).text_color(t.working).child(`${f.findings} finding${f.findings === 1 ? "" : "s"}`)))
      .child(div().flex_none().text_color(t.done).child(f.add ? `+${f.add}` : "")).child(div().flex_none().text_color(t.ansi1).child(f.del ? `−${f.del}` : "")))),
    note(t, "rv-chg-note", "Read-only: the reviewer works in a detached checkout and cannot change the PR.")];
}
