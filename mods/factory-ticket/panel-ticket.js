// The run panel's Brief, Activity and Changes tabs, as docs/prototypes/ticket-v2 draws them: the ticket's inner data
// (the ask as a doc card, done-when checks, its questions and answers, where it came from), the event log, and the
// changed files with the ready rules. What they say is lib/panelticket.js's. Each function returns the tab's rows;
// elements have one parent, so call them per draw.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec } from "herdr";
import { act, showFile } from "./lib/store.js";
import { briefModel, eventLog, whoTone, ruleRows, plus, minus } from "./lib/panelticket.js";
import { checkCount } from "./lib/ticketv2.js";

const tones = (t, askC) => ({ working: t.working, accent: t.accent, done: t.done, ask: askC, muted: t.muted, ok: t.done, bad: t.ansi1, dim: t.dim });

const lbl = (t, text, right) => h_flex().gap(8).items_center().text_size(10.5).text_color(t.dim)
  .child(div().flex_1().child(text.toUpperCase())).when(Boolean(right), (el) => el.child(div().text_size(11.5).text_color(t.muted).child(right)));
const hint = (t, id, text) => div().id(id).flex_none().px(10).py(8).rounded(8).border(1).border_dashed().border_color(t.border).text_size(12).text_color(t.muted).child(text);
const chip = (t, ticket, mono, file, tip, id) => div().id(id).flex_none().px(5).py(1).rounded(3).bg(t.raised).font_family(mono).text_size(12).text_color(t.accent)
  .cursor_pointer().hover((st) => st.text_color(t.foreground)).tooltip(`${file}: open it${tip ? ` (${tip})` : ""}`)
  .on_click((_e, cx) => { showFile(ticket, file); cx.notify(); }).child(file);

// BRIEF: the ask, its checks, its questions, where it came from, the blueprint pick.
export function briefTab({ t, mono, ticket, files, repo, waiting, askC, kind, liveAsk, readyRules }) {
  const b = briefModel(ticket, files, repo, waiting, readyRules);
  const d = b.doc;
  const doc = d.file || d.goal
    ? v_flex().id("run-ask").flex_none().rounded(9).border(1).border_color(t.border).bg(t.background).overflow_hidden()
      .child(h_flex().id("brief-doc-head").gap(8).px(12).py(7).items_center().border_b(1).border_color(t.border).text_size(12).text_color(t.muted)
        .child(div().font_semibold().text_color(t.foreground).child("Brief"))
        .when(Boolean(d.file), (el) => el.child(div().id("brief-doc-file").px(5).rounded(3).font_family(mono).text_color(t.accent).cursor_pointer()
          .hover((st) => st.text_color(t.foreground)).tooltip(`${d.file}: open it`).on_click((_e, cx) => { showFile(ticket, d.file); cx.notify(); }).child(d.file)))
        .child(div().flex_1())
        .when(Boolean(d.by), (el) => el.child(div().text_color(t.dim).child(d.by))))
      .child(v_flex().px(12).py(10).gap(8).text_size(13)
        .child(v_flex().gap(2).child(div().text_size(10.5).text_color(t.dim).child("GOAL"))
          .child(d.goal ? div().text_color(t.foreground).child(d.goal) : div().text_color(t.dim).child("No goal written yet: the spec stage writes INTENT.md.")))
        .child(v_flex().id("brief-done").gap(3).child(lbl(t, "Done when", d.doneWhen.length ? String(d.doneWhen.length) : ""))
          .children(d.doneWhen.length ? d.doneWhen.map((x, i) => h_flex().id(`done-${i}`).gap(8).items_start().text_size(12.5).text_color(t.muted)
            .child(div().w(14).flex_none().text_color(x.ok ? t.done : t.dim).child(x.ok ? "✓" : "○")).child(div().flex_1().min_w_0().child(x.text)))
            : [div().text_size(12.5).text_color(t.dim).child("No checks written yet. The spec stage lists what done means.")]))
        .child(v_flex().gap(2).child(lbl(t, "Out of scope")).child(div().text_size(12.5).text_color(d.outOfScope ? t.muted : t.dim).child(d.outOfScope ?? "Nothing ruled out yet."))))
    : v_flex().id("run-ask").flex_none().gap(6)
      .child(hint(t, "brief-empty", "The brief fills in as the ticket moves: the goal, what done means and what's out of scope. Triage writes GROOMING.md, the spec stage INTENT.md."))
      .child(div().h(10).rounded(5).bg(t.raised).w(200)).child(div().h(10).rounded(5).bg(t.raised)).child(div().h(10).rounded(5).bg(t.raised).w(120));
  const nq = b.open.length + b.answered.length;
  const questions = v_flex().id("run-questions").flex_none().gap(6).child(lbl(t, "Questions", nq ? (b.open.length ? `${b.open.length} waiting` : `${b.answered.length} answered`) : ""))
    .children([
      ...b.open.map((q, i) => v_flex().id(`bq-open-${i}`).gap(1).pl(10).border_l(2).border_color(askC).text_size(12.5)
        .child(div().text_color(t.foreground).child(`${q.label} · ${q.ask}`)).child(div().text_size(11.5).text_color(t.dim).child(`Waiting on you · ${q.who}`))),
      ...(!b.open.length && liveAsk ? [v_flex().id("run-q-live").gap(1).pl(10).border_l(2).border_color(askC).text_size(12.5)
        .child(div().text_color(t.foreground).child(liveAsk)).child(div().text_size(11.5).text_color(t.dim).child("Waiting on you, in the live terminal"))] : []),
      ...b.answered.map((q, i) => v_flex().id(`bq-${i}`).gap(1).pl(10).border_l(2).border_color(askC).text_size(12.5).text_color(t.muted)
        .child(div().child(q.ask))
        .child(h_flex().gap(4).child(div().child("You:")).child(div().font_semibold().text_color(t.foreground).child(q.answer)))),
      ...(!nq && !liveAsk ? [div().text_size(12.5).text_color(t.dim).child("No questions yet. Anything the agents ask you shows here with your answer.")] : []),
      ...b.decided.map((x, i) => h_flex().id(`bq-dec-${i}`).gap(6).text_size(12).text_color(t.dim).child(div().flex_none().child("decided")).child(div().flex_1().min_w_0().text_color(t.muted).child(x))),
    ]);
  const source = v_flex().id("run-source").flex_none().gap(5).child(lbl(t, "Where it came from"))
    .child(h_flex().gap(6).items_center().text_size(12.5).text_color(t.muted).child(div().min_w_0().child(b.source.line))
      .when(Boolean(b.source.url), (el) => el.child(div().id("brief-source-open").flex_none().text_color(t.accent).cursor_pointer()
        .hover((st) => st.text_color(t.foreground)).on_click(() => exec("open", [b.source.url])).child("open ↗"))))
    .child(h_flex().id("brief-refs").gap(6).flex_wrap().items_center()
      .children(b.refs.length ? b.refs.map((r) => chip(t, ticket, mono, r.file, r.tip, `ref-${r.file}`))
        : [div().text_size(12).text_color(t.dim).child("No files yet: triage writes GROOMING.md, the spec stage INTENT.md.")]));
  const pick = v_flex().id("brief-pick").flex_none().gap(3).child(lbl(t, "Blueprint", b.pick ? "auto-triaged" : ""))
    .child(b.pick ? h_flex().gap(8).items_start().text_size(12.5)
      .child(div().flex_none().px(6).rounded(4).border(1).border_color(t.accent).font_family(mono).text_color(t.accent).child(b.pick.blueprint))
      .child(div().flex_1().min_w_0().text_color(t.muted).child(b.pick.reason ?? "Triage gave no reason."))
      : div().text_size(12.5).text_color(t.dim).child("No blueprint yet. Triage picks one once the ticket is pushed."));
  return [doc, questions, source, pick];
}

// ACTIVITY: the event log, the lead's line, the checks.
export function activityTab({ t, mono, ticket, run, now, askC }) {
  const C = tones(t, askC);
  const rows = eventLog(ticket.events, now);
  const RESULT = { pass: ["✓", t.done], fail: ["✗", t.ansi1], broken: ["⚠", t.blocked], pending: ["○", t.dim] };
  return [
    hint(t, "act-hint", "Orange rows are things the daemon did by itself. You only see them; you are not asked."),
    ...(run.lead ? [v_flex().id("run-lead").flex_none().gap(3).child(lbl(t, "Ticket lead", run.lead.ls.text))
      .when(Boolean(run.lead.l), (el) => el.child(div().text_size(12).text_color(t.dim).child(run.lead.l.last)).children(run.lead.l.prs.map((x, i) => div().id(`lead-pr-${i}`).text_size(12).text_color(t.dim).child(x))))] : []),
    v_flex().id("panel-journal").flex_none().gap(1).child(lbl(t, "Events", rows.length ? String(rows.length) : ""))
      .children(rows.length ? rows.map((e, i) => h_flex().id(`pev-${i}`).gap(8).py(2).text_size(12).items_start()
        .child(div().w(42).flex_none().text_color(t.dim).child(e.time))
        .child(div().w(64).flex_none().truncate().text_color(C[whoTone(e.who)]).child(e.who))
        .child(div().flex_1().min_w_0().text_color(t.muted).child(e.text)))
        : [div().text_size(12.5).text_color(t.dim).child("Nothing yet. Once the ticket is in the factory this shows what agents did, and what the daemon did on its own.")]),
    v_flex().id("run-checks").flex_none().gap(2).child(lbl(t, "Checks", checkCount(run.ck)))
      .children(run.ck.length ? run.ck.slice(0, 12).map((c, i) => {
        const [m, col] = RESULT[c.result] ?? RESULT.pending;
        return h_flex().id(`ck-${i}`).gap(8).py(2).items_start().text_size(12)
          .child(div().w(12).flex_none().text_color(col).child(m))
          .child(v_flex().flex_1().min_w_0().child(div().text_color(t.foreground).child(c.name)).when(Boolean(c.detail), (el) => el.child(div().text_color(t.dim).child(c.detail))))
          .when(Boolean(c.when), (el) => el.child(div().flex_none().text_color(t.dim).child(c.when)));
      }) : [div().text_size(12.5).text_color(t.dim).child("No checks have run yet. The checker writes EVIDENCE.md at Verify.")]),
  ];
}

// CHANGES: files as rows, PRs, the ready rules grid.
export function changesTab({ t, mono, ticket, p, rules, readyCount, prs, askC }) {
  const STATUS_C = { A: t.done, D: t.ansi1, R: t.accent, M: t.accent };
  const ch = p.changes;
  const files = v_flex().id("panel-changes").flex_none().gap(3)
    .child(h_flex().gap(8).items_center().child(div().flex_1().child(lbl(t, "Files changed", ch.files.length ? String(ch.files.length) : "")))
      .when(ch.files.length > 0, (el) => el.child(h_flex().id("changes-diff").flex_none().gap(6).px(9).py(3).rounded(6).border(1).border_color(t.border).text_size(12).cursor_pointer()
        .text_color(t.foreground).hover((st) => st.border_color(t.accent)).tooltip("The whole diff in a window").on_click(() => act({ kind: "diff" }, ticket))
        .child(div().child("Diff")).child(div().text_color(t.dim).child("d")))))
    .when(Boolean(ch.total), (el) => el.child(div().text_size(11.5).text_color(t.dim).child(ch.total)))
    .children(ch.files.length ? ch.files.map((f, i) => h_flex().id(`chg-${i}`).gap(8).px(6).py(3).rounded(5).items_center().font_family(mono).text_size(12).cursor_pointer()
      .hover((st) => st.bg(t.hover)).tooltip(`${f.path}: open it`).on_click((_e, cx) => { showFile(ticket, f.path); cx.notify(); })
      .child(div().w(10).flex_none().text_color(STATUS_C[f.status] ?? t.accent).child(f.status))
      .child(div().flex_1().min_w_0().truncate().text_color(t.foreground).child(f.path))
      .child(div().flex_none().text_color(t.done).child(plus(f.add))).child(div().flex_none().w(34).text_right().text_color(t.ansi1).child(minus(f.del))))
      : [div().id("changes-note").text_size(12.5).text_color(t.dim).child(ch.note ?? "No changes yet. Files appear here as the builders edit them.")])
    .when(ch.files.length > 0, (el) => el.child(div().text_size(11.5).text_color(t.dim).child("Click a file to read it. Markdown opens rendered.")));
  const r = ruleRows(rules);
  const rulesEl = v_flex().id("ready-rules").flex_none().gap(3).child(lbl(t, "Ready rules", r.total ? `${r.pass} of ${r.total}` : (readyCount ?? "")))
    .children(r.total ? r.rows.map((pair, i) => h_flex().id(`rules-row-${i}`).gap(14).items_start().text_size(12.5)
      .children(pair.map((x, j) => h_flex().id(`rule-${i}-${j}`).flex_1().min_w_0().gap(6).items_start().tooltip(x.detail || x.text)
        .child(div().w(12).flex_none().text_color(x.tone === "ok" ? t.done : x.tone === "bad" ? t.ansi1 : t.dim).child(x.mark))
        .child(div().flex_1().min_w_0().text_color(t.foreground).child(x.text))))
      .when(pair.length === 1, (el) => el.child(div().flex_1())))
      : [div().text_size(12.5).text_color(t.dim).child(readyCount ? `${readyCount} pass.` : "Not checked yet. The pr stage checks them before it opens the PR.")]);
  return [files, prs(), rulesEl];
}
