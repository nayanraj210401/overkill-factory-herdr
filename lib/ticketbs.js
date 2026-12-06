// The V2 Ticket page for a watched PR and its review rounds (docs prototype state 8, "PR watched · review round").
// Pure, no Herdr imports, so the page, the sidebar and `node --test` share it. Everything here reads what status.json
// carries: ticket.pr / prs[].review (the watcher), ticket.round (daemon/babysit.ts: the round's comments, verdicts,
// open-round tokens, away pushbacks, agreement) and the journal's events. What the daemon does not store (merge conflicts,
// a round's dollar cost, a closed round's cost, the pre-judge's reason text) is never shown or guessed.
import { ago, compact } from "./model.js";
import { bsState, roundRows, watchParts } from "./babysit.js";
import { ticketKind } from "./ticketv2.js";
import { isReviewTicket } from "./ticketreview.js";

const plural = (n, one, many) => `${n} ${n === 1 ? one : many ?? `${one}s`}`;
const ROUND_FILE = (n) => `REVIEW-ROUND-${n}.md`;
const who = (list) => [...new Set(list.filter(Boolean))].map((a) => `@${a}`).join(", ") || "a reviewer";
const pct = (x) => `${Math.round(x * 100)}%`;

// A ticket's view of its watched PR, or null: a review ticket (its own page), a ticket with no PR to name, or one
// bsState has no substate for. state: watch | round | ask | away.
export function bsView(t, now = Date.now()) {
  if (!t || isReviewTicket(t)) return null;
  const state = bsState(t);
  if (!state) return null;
  const w = watchParts(t, now);
  const number = w?.number ?? t.pr?.number ?? (t.prs ?? []).find((p) => p.number != null)?.number ?? null;
  if (number == null) return null;
  const rows = roundRows(t);
  const round = t.round ?? null;
  const open = Boolean(round) && !round.closed_at;
  const count = (f) => rows.filter(f).length;
  return {
    state, number, round, rows, open, n: round?.n ?? null, ready: ticketKind(t) === "ready", kind: ticketKind(t),
    pr: w?.pr ?? t.pr ?? null, parts: w?.parts ?? [], watched: Boolean(w),
    fixed: count((r) => r.state === "fixed"), busy: count((r) => r.state === "judging" || r.state === "fixing"),
    pushed: count((r) => r.verdict === "pushback"), replied: count((r) => r.state === "replied"), esc: rows.filter((r) => r.needsYou),
    authors: [...new Set(rows.map((r) => r.author).filter(Boolean))],
  };
}

// The head chip: "PR #277 · watched · CI green" (red: warn colour, green: good). tone: ok | bad | null.
export function bsChip(v) {
  const ci = v.pr?.ci;
  const word = ci === "pass" ? "CI green" : ci === "fail" ? "CI red" : ci === "running" ? "CI running" : null;
  return { id: "pr", label: "PR", value: [`#${v.number}`, v.watched ? "watched" : null, word].filter(Boolean).join(" · "), tone: ci === "pass" ? "ok" : ci === "fail" ? "bad" : null,
    tip: v.pr?.ci_fail ? `Failing: ${v.pr.ci_fail}` : null };
}

// The strip's tag while a round is open: "↺ review round 1 · babysitter".
export const bsStripTag = (v) => (v.open ? `↺ review round ${v.n} · babysitter` : null);

// The banner, in the page's three parts: { head, rest, tone: ask | work | ok | idle }, or null to keep the usual one
// (a watched PR on a ticket whose agent is still working says "nothing is running" wrongly).
export function bsBanner(v, now = Date.now()) {
  if (v.state === "watch") {
    if (v.kind === "working") return null;
    const rest = [...v.parts, v.round ? `round ${v.n} settled` : "no review comments yet", v.ready ? "the merge is yours" : null].filter(Boolean).join(" · ");
    return { head: `Nothing is running · watching PR #${v.number}`, rest, tone: v.ready ? "ask" : "idle" };
  }
  if (v.state === "round") {
    const c = v.round.cost, b = v.round.budget;
    const tok = c ? `${compact(c.input + c.output)} tokens${b?.input ? ` of ${compact(b.input)} in` : ""}` : null;
    return { head: `Babysitter is fixing ${plural(v.busy, "comment")}`, rest: [`round ${v.n}`, who(v.authors) + "'s review", `started ${ago(v.round.started_at, now)}`, tok].filter(Boolean).join(" · "), tone: "work" };
  }
  if (v.state === "ask") {
    return { head: "A review comment needs you", rest: [v.fixed ? `babysitter fixed ${v.fixed}` : null, `${v.esc.length} ${v.esc.length === 1 ? "needs" : "need"} a product decision`].filter(Boolean).join(" · "), tone: "ask" };
  }
  const away = v.round.away_pushbacks;
  return { head: `Round ${v.n} settled · watching PR #${v.number}`, rest: [`fixed ${v.fixed}, pushed back ${v.pushed}`, away ? `${away} while you were away` : null, v.ready ? "the merge is yours" : "waiting for the reviewer"].filter(Boolean).join(" · "), tone: "ok" };
}

// The sidebar's second line: "babysitter fixing 2 comments · round 1", or null (the usual line).
export function bsLine(t) {
  const v = bsView(t);
  if (!v) return null;
  if (v.state === "round") return `babysitter fixing ${plural(v.busy, "comment")} · round ${v.n}`;
  if (v.state === "ask") return `review comment needs you · round ${v.n}`;
  if (v.kind === "working") return null;
  const rules = (t.detail ?? "").match(/(\d+ of \d+) ready rules/)?.[1];
  return `PR #${v.number} watched${v.ready ? " · your merge" : ""}${v.state === "away" ? ` · round ${v.n} settled` : ""}${v.ready && rules ? ` · ${rules} rules` : ""}`;
}

// The journal's row that says the lead handed the round on, if there is one (a lead row naming the babysitter since the round opened).
// Without one the chat says only "babysitter": a handoff is never assumed.
export function leadHandoff(t) {
  const since = t?.round?.started_at ?? "";
  return (t?.events ?? []).filter((e) => (e.who === "lead" || String(e.kind).startsWith("lead-")) && /babysit/i.test(e.text ?? "") && (!since || e.at >= since)).at(-1) ?? null;
}

// The chat's rows after the transcript, in order: { kind: sys | auto | card | away | you | move, ... }.
// `files`: the ticket's files by name (REVIEW-ROUND-n.md is linked only when it is there).
export function bsFlow(t, v, { now = Date.now(), files = {} } = {}) {
  const out = [{ kind: "sys", text: `PR #${v.number} is ${v.watched ? "watched" : "linked"} · the daemon follows it until it merges or closes on GitHub` }];
  if (!v.round) {
    out.push({ kind: "auto", who: "daemon", bold: `Watching PR #${v.number}.`, rest: `${v.parts.length ? `${v.parts.join(" · ")}. ` : ""}No review comments yet. A merge or close on GitHub updates this ticket by itself.${v.ready ? " Nothing for you to do until you merge." : ""}` });
    return out;
  }
  const r = v.round, n = r.n, file = files[ROUND_FILE(n)] != null ? ROUND_FILE(n) : null;
  const places = v.rows.map((x) => x.where).filter(Boolean);
  out.push({ kind: "sys", text: `Round ${n} opened ${ago(r.started_at, now)} · ${who(v.authors)} reviewed PR #${v.number}` });
  out.push({ kind: "auto", who: "daemon", bold: `${plural(v.rows.length, "review comment")} from ${who(v.authors)}.`,
    rest: `${places.length ? `${places.slice(0, 4).join(", ")}${places.length > 4 ? "…" : ""}. ` : ""}Opened round ${n}.`, file });
  const said = ["fix", "pushback", "escalate"].map((k) => [k, r.comments.filter((c) => c.suggested === k).length]).filter(([, c]) => c > 0)
    .map(([k, c]) => `${k === "pushback" ? "push back" : k} ${c}`);
  if (said.length) out.push({ kind: "auto", who: "pre-judge", bold: `Pre-judged: ${said.join(" · ")}.`, rest: "Only an escalation asks you." });
  const hand = leadHandoff(t);
  if (hand) out.push({ kind: "auto", who: "lead", bold: `Ticket lead handed round ${n} to the babysitter.`, rest: hand.text });
  const mine = v.rows.filter((x) => x.by === "babysitter" || x.state === "fixing" || x.state === "fixed" || x.state === "replying" || x.state === "replied");
  if (mine.length) {
    const bits = v.open && v.busy ? [`fixing ${v.busy}`] : [];
    if (v.fixed) bits.push(`fixed ${v.fixed}`);
    if (v.pushed) bits.push(`pushed back ${v.pushed}${v.replied ? ` (${v.replied} replied)` : ""}`);
    const shas = v.rows.filter((x) => x.sha).map((x) => x.sha);
    out.push({ kind: "auto", who: "babysitter", bold: `Round ${n}: ${bits.join(" · ") || "working"}.`, rest: shas.length ? `Pushed ${shas.join(", ")}.` : "" });
  }
  out.push({ kind: "card", file });
  // Pushbacks the babysitter made while you were away, and what you decided yourself since.
  const away = r.away_pushbacks > 0 ? t.round.comments.filter((c) => c.verdict === "pushback" && c.decided_by === "babysitter").slice(-r.away_pushbacks) : [];
  for (const c of away) {
    const row = v.rows.find((x) => x.id === c.id);
    const a = r.agreement;
    const text = a?.rate != null ? `your past verdicts agree ${pct(a.rate)} (needs ${pct(a.min)})` : a ? `no agreement score yet (needs ${pct(a.min)})` : "no agreement score";
    out.push({ kind: "away", who: "babysitter", bold: `Away: pushed back on ${row?.where ?? `C${c.id}`}`, rest: `${text}.`, fix: bsLabel(t, c.id, "fix") });
  }
  for (const x of v.rows.filter((y) => y.by === "you" && y.verdict)) {
    out.push({ kind: "auto", who: "you", bold: `You set C${x.id}${x.where ? ` on ${x.where}` : ""} to ${x.word}.`, rest: x.verdict === "fix" ? (x.state === "fixed" ? `Fixed ${x.sha ?? ""}`.trim() : "The babysitter does it as a fix in the next round.") : x.state === "replied" ? "Replied." : "The babysitter replies." });
  }
  return out;
}

// `factory label <ticket> C<n> <verdict>`: your verdict on a comment. It also corrects the pre-judge and the babysitter
// (the label wins, settles the memory, and feeds the agreement the away rule reads).
export function bsLabel(t, id, verdict) {
  return { args: ["label", String(t.id), `C${id}`, verdict], done: `#${t.id}: C${id} set to ${verdict === "pushback" ? "push back" : verdict}`, verdict };
}

// The Your move card for an escalation: the first comment whose verdict is escalate and unresolved. null with none.
// Two options, each `factory label`; the text box sends your words as a note (`factory msg`) after the label.
export const BS_OPTIONS = [
  { n: 1, verdict: "pushback", label: "Push back", detail: "The babysitter replies to the reviewer that it is out of scope. It can be its own ticket." },
  { n: 2, verdict: "fix", label: "Do it in this PR", detail: "The babysitter makes the change and pushes; CI runs again." },
];
export function bsMove(t, v) {
  const c = v?.esc[0];
  if (!c) return null;
  return { title: "A review comment needs a decision.", comment: c, options: BS_OPTIONS, more: v.esc.length - 1,
    why: `${c.author ? `@${c.author}` : "A reviewer"} asked${c.where ? ` on ${c.where}` : ""}: "${c.body}"${v.fixed ? ` ${plural(v.fixed, "fix", "fixes")} already pushed.` : ""} The pre-judge and the babysitter would not call this one.`.trim(),
    next: "Only escalations ask you. Your answer is saved as your verdict (factory label): it settles the comment, and it counts toward the agreement the away rule reads.",
    answer: (verdict, text) => {
      const steps = [bsLabel(t, c.id, verdict).args];
      if ((text ?? "").trim()) steps.push(["msg", String(t.id), `Re C${c.id}${c.where ? ` (${c.where})` : ""}: ${text.trim()}`]);
      return { steps, done: bsLabel(t, c.id, verdict).done };
    } };
}

// The PR tab's facts: { number, state, url, checked, ci, review, rounds }.
export function bsFacts(t, v, now = Date.now()) {
  const p = v.pr ?? {};
  const review = (t.prs ?? []).find((x) => x.number === v.number)?.review ?? null;
  const ci = p.ci === "pass" ? "green" : p.ci === "fail" ? `red${p.ci_fail ? `: ${p.ci_fail}` : ""}` : p.ci === "running" ? "running" : p.ci === "none" ? "none" : null;
  return { number: v.number, state: p.state ?? "open", url: p.url ?? null, checked: p.checked_at ? ago(p.checked_at, now) : null, ci, review, watched: v.watched };
}

export const BS_WHO = "The pre-judge sorts each comment: fix, push back or escalate. The babysitter does the fixes and the replies. Only an escalation asks you.";
export const bsAwayRule = (r) => `While you are away it pushes back only where your past verdicts agree ${r?.agreement ? pct(r.agreement.min) : "enough"} or more (away.min_agreement).`;

// The Memory tab's "Your review verdicts" layer, only when ticket.round carries the agreement: { count, rate, min, ok } or null.
export function bsVerdicts(t) {
  const a = t?.round?.agreement;
  if (!a || (a.rate == null && !(a.examples > 0))) return null;
  return { count: a.examples ?? 0, rate: a.rate, min: a.min, ok: a.ok,
    text: `What you decided on past review comments: fix, push back or escalate. The pre-judge and the babysitter read them.${a.rate != null ? ` Agreement on your past verdicts: ${pct(a.rate)}.` : ""} The away rule needs ${pct(a.min)} (away.min_agreement).` };
}

// The budget card's round line: tokens the open round has used against review.round_budget. null without a budget or an open round.
export function bsRoundBudget(v) {
  const r = v?.round;
  if (!r || r.closed_at || !r.cost || !r.budget || (r.budget.input == null && r.budget.output == null)) return null;
  const inF = r.budget.input ? r.cost.input / r.budget.input : 0, outF = r.budget.output ? r.cost.output / r.budget.output : 0;
  const f = Math.max(inF, outF);
  return { n: r.n, fill: Math.min(1, f), level: f >= 1 ? "out" : f >= 0.8 ? "warn" : "ok",
    right: `${compact(r.cost.input)}${r.budget.input ? ` of ${compact(r.budget.input)}` : ""} in · ${compact(r.cost.output)}${r.budget.output ? ` of ${compact(r.budget.output)}` : ""} out` };
}

// The journal plus what the round's own timestamps say: "round n opened" and "round n closed" (daemon rows).
export function bsEvents(t) {
  const r = t?.round;
  if (!r) return t?.events ?? [];
  const extra = [{ kind: "round", text: `opened review round ${r.n} (${plural(r.comments.length, "comment")})`, at: r.started_at, who: "daemon" },
    ...(r.closed_at ? [{ kind: "round", text: `closed review round ${r.n}`, at: r.closed_at, who: "daemon" }] : [])];
  return [...(t.events ?? []), ...extra].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}
