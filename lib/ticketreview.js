// The V2 Ticket page for a peer review: a teammate's PR (plan.md, "Peer review"). Pure, no Herdr
// imports, so the page, the sidebar and `node --test` share it. Everything here reads what the
// daemon writes today: the ticket in status.json (trigger_name review, the peer-review blueprint,
// title "Review <owner/repo>#<n>: <title>") and its PR's entry in reviews.json (lib/reviews.js:
// `ticket` is the entry's ticket id). What the daemon does not write yet (plan: "Not yet": the
// pending review's presence beyond `pending_review`, outcome signals) is never invented here.
import { compact } from "./model.js";
import { ticketKind, section } from "./ticketv2.js";
import { riskLevel, verdictText, key as prKey } from "./reviews.js";
import { laneRows } from "./blueprints.js";

export const REVIEW_BLUEPRINT = "peer-review";
export const DEFAULT_STAGES = ["prep", "story", "review", "verify", "post"];
const TITLE = /^Review (\S+\/[^\s#]+)#(\d+): ?(.*)$/;

// The PR a review ticket is named after: { slug, number, title } from its title, else null.
export function reviewKeyOf(t) {
  const m = TITLE.exec(t?.title ?? "");
  return m ? { slug: m[1], number: Number(m[2]), title: m[3] } : null;
}

// The reviews.json entry of a review ticket: the one whose `ticket` is this ticket's id, else the one
// the ticket's title names (a PR the queue lost keeps its page).
export function reviewEntry(t, doc) {
  if (!t || !doc?.prs) return null;
  const by = doc.prs.find((p) => p.ticket != null && p.ticket === t.id);
  if (by) return by;
  const k = reviewKeyOf(t);
  return k ? doc.prs.find((p) => p.repo === k.slug && p.number === k.number) ?? null : null;
}

// Does this ticket get the review page? An entry that names it, or the peer-review blueprint
// (the daemon's default for review.blueprint; a rule can pick another, which the entry still finds).
export const isReviewTicket = (t, doc = null) => Boolean(t) && (Boolean(reviewEntry(t, doc)) || String(t.blueprint ?? "").startsWith(REVIEW_BLUEPRINT));

// queued: not started; working: its agent runs; ready: nothing runs, your review waits;
// stopped: parked, paused or blocked; ended: merged or closed.
export function reviewState(t) {
  const kind = ticketKind(t);
  if (kind === "ready") return "ready";
  if (kind === "working") return "working";
  if (["merged", "closed"].includes(t?.state)) return "ended";
  if (kind === "asks" || kind === "parked" || ["paused", "blocked"].includes(t?.state)) return "stopped";
  return "queued";
}

// low | medium | high: the entry's own `level` when a later daemon writes one, else the risk score's.
export function levelOf(pr) {
  const l = pr?.level ?? (pr ? riskLevel(pr) : null);
  return l === "med" ? "medium" : l;
}

// The budget as the card draws it. `used` is what reviews.json counts for the PR (the ticket's own tokens
// when it has them), `limit` is review.budget.per_pr (null: none set), the bar's tick is the estimate.
export function reviewBudget(pr, t = null, state = "queued") {
  const b = pr?.budget;
  if (!b) return null;
  const used = Math.max(b.used ?? 0, (t?.tokens?.input ?? 0) + (t?.tokens?.output ?? 0));
  const scale = Math.max(b.limit ?? 0, b.estimate, used, 1);
  const unfit = state === "queued" && b.fits === false;
  const level = used >= (b.limit ?? Infinity) ? "out" : unfit ? "warn" : "ok";
  const right = unfit ? `does not fit · short by ${compact(b.short_by ?? 0)}${b.over ? ` in ${overLabel(b.over)}` : ""}`
    : b.limit ? `${compact(used)} of ${compact(b.limit)} tokens` : `${compact(used)} tokens · no per-PR limit set`;
  const tk = t?.tokens;
  const left = state === "queued" ? `not started · estimate ${compact(b.estimate)}`
    : `${tk ? `${compact(tk.input)} in · ${compact(tk.output)} out` : `${compact(used)} used`} · estimate ${state === "working" ? "" : "was "}${compact(b.estimate)}`.replace("estimate  ", "estimate ");
  return { used, limit: b.limit ?? null, estimate: b.estimate, fill: Math.min(1, used / scale), tick: Math.min(1, b.estimate / scale), level, unfit, right, left, chip: `est. ${compact(b.estimate)} of ${b.limit ? compact(b.limit) : "no limit"}` };
}

const overLabel = (o) => o ?? "what is left";

// "Does it fit?": only what reviews.json carries. `over` names the tightest line that fails and `short_by` how much;
// the per-PR line is worked out from limit and used. The other windows are not listed one by one, because
// the file does not carry them.
export function fitRows(pr) {
  const b = pr?.budget;
  if (!b) return { rows: [], note: "reviews.json has no budget for this PR yet." };
  const rows = [];
  const perPr = "review.budget.per_pr";
  if (b.fits === false && b.over) rows.push({ name: overLabel(b.over), ok: false, text: `short by ${compact(b.short_by ?? 0)}`, left: b.estimate - (b.short_by ?? 0) });
  if (b.limit && b.over !== perPr) {
    const left = Math.max(0, b.limit - b.used);
    rows.push({ name: perPr, ok: b.estimate <= left, text: b.estimate <= left ? "" : `short by ${compact(b.estimate - left)}`, left });
  }
  const note = b.fits ? "Every limit the daemon knows has room for the estimate."
    : "reviews.json names only the tightest limit that fails. The other windows are not listed one by one.";
  return { rows, note };
}

// The strip: the blueprint's stages (default prep, story, review, verify, post), then "Submit · you".
// `at`: the ticket's stage. Submit is not a blueprint stage; it is the pending review on GitHub.
export const SUBMIT_TIP = "Submit is not a blueprint stage: peer-review has no human gate. It is your pending review on GitHub, which you open, adjust and submit.";
export function reviewStages(bp, state, at) {
  const names = bp?.stages?.length ? laneRows(bp).map((r) => r.name).filter((n) => n !== "end") : DEFAULT_STAGES;
  const i = names.indexOf(at);
  const rows = names.map((name, j) => {
    let s = "todo";
    if (state === "ready" || state === "ended") s = "done";
    else if (state === "working" || state === "stopped") s = i < 0 ? (j === 0 ? "now" : "todo") : j < i ? "done" : j === i ? (state === "stopped" ? "park" : "now") : "todo";
    return { name, state: s };
  });
  return [...rows, { name: "Submit · you", state: state === "ready" ? "you" : "todo", tip: SUBMIT_TIP }];
}

// The blueprint tab's rows: each stage's agent and output, from the blueprint's own stage when it is known.
export function reviewStageRows(bp, state, at) {
  const by = Object.fromEntries((bp?.stages ?? []).map((s) => [s.id, s]));
  const rows = reviewStages(bp, state, at).map((r) => {
    const s = by[r.name];
    const sub = r.tip ? "you · submit it on GitHub" : s ? [s.agent ?? (s.check ? `check: ${s.check}` : "daemon"), s.output, s.on_fail ? `on fail goes back to ${s.on_fail}` : null].filter(Boolean).join(" · ") : "";
    return { ...r, name: r.tip ? "Submit" : r.name[0].toUpperCase() + r.name.slice(1), sub };
  });
  return rows;
}

// The PR's own words for what happened to it, per state: { head, rest, tone } (tone: ask | work | idle).
export function reviewBanner(t, pr, state) {
  const b = pr?.budget;
  if (state === "queued") {
    return b && b.fits === false
      ? { head: "Waiting for you to start", rest: `Does not fit ${overLabel(b.over)}: short by ${compact(b.short_by ?? 0)}. Run it anyway, or wait for the reset.`, tone: "ask" }
      : { head: "Queued", rest: "not started yet", tone: "idle" };
  }
  if (state === "working") return { head: `${t.agent ?? "The reviewer"} is working`, rest: [t.stage ?? "starting", b ? `${compact(Math.max(b.used, (t.tokens?.input ?? 0) + (t.tokens?.output ?? 0)))}${b.limit ? ` of ${compact(b.limit)}` : ""} tokens` : null].filter(Boolean).join(" · "), tone: "work" };
  if (state === "ready") {
    const parts = [pr?.pending_review ? "pending on GitHub, only you can see it" : "no pending review on GitHub yet", pr?.verdict ? `verdict ${verdictText(pr)}` : null, pr ? `risk ${levelOf(pr)}` : null];
    return { head: "Nothing is running · your review is waiting", rest: parts.filter(Boolean).join(" · "), tone: "ask" };
  }
  if (state === "ended") return { head: "Nothing is running", rest: `${t.state} · nothing left to do`, tone: "idle" };
  return null; // stopped: the page's usual banner
}

// The header's chips: { id, label, value, tone, tip, bud }.
export function reviewChips(t, pr, state) {
  const k = reviewKeyOf(t);
  const chips = [{ id: "blueprint", label: "blueprint", value: t.blueprint ?? REVIEW_BLUEPRINT }];
  if (pr) {
    chips.push({ id: "from", label: "from", value: `review queue · @${pr.author}`, tip: "reviews.json does not say whether you were asked directly or the PR came from a teammate (review.queue)" });
    const lv = levelOf(pr);
    chips.push({ id: "risk", label: "risk", value: `${pr.risk.score} · ${lv}`, tone: lv === "high" ? "bad" : lv === "medium" ? "warn" : null });
    chips.push({ id: "size", label: null, value: `+${pr.additions} −${pr.deletions}` });
  } else if (k) chips.push({ id: "from", label: "PR", value: `${k.slug}#${k.number}` });
  chips.push({ id: "worktree", label: null, value: "read-only worktree" });
  const b = reviewBudget(pr, t, state);
  if (b) chips.push({ id: "rbud", label: "review budget", value: b.chip, bud: b, tone: b.unfit ? "warn" : null });
  return chips;
}

// The header title: "owner/repo#n" and the PR's title.
export function reviewTitle(t, pr) {
  const k = reviewKeyOf(t);
  return pr ? { id: prKey(pr), text: pr.title } : k ? { id: `${k.slug}#${k.number}`, text: k.title } : { id: `#${t.id}`, text: t.title };
}

// What the daemon did at intake, as the chat's first rows: { kind: sys | auto, ... }.
export function intakeRows(t, pr, state) {
  if (!pr) return [{ kind: "sys", text: "Queued by intake · no grooming, no interview: the PR is the brief" }];
  const rows = [{ kind: "sys", text: `Queued by intake · @${pr.author}'s PR in ${pr.repo} · no grooming, no interview: the PR is the brief` }];
  const lv = levelOf(pr);
  const why = pr.risk.reasons.length ? ` ${pr.risk.reasons.join("; ")}.` : "";
  rows.push({ kind: "auto", who: "daemon", bold: `Intake scored it ${pr.risk.score} · ${lv}.`, rest: `${why || ""}${lv === "low" ? "" : " Your review is written as a pending review unless review.levels says submit."}`.trim() });
  const b = pr.budget;
  if (state === "queued" && b && b.fits === false) rows.push({ kind: "auto", who: "daemon", bold: "Not started:", rest: `this review needs about ${compact(b.estimate)} tokens and ${overLabel(b.over)} has ${compact(Math.max(0, b.estimate - (b.short_by ?? 0)))} left. A PR that does not fit does not start on its own.` });
  return rows;
}

// The findings, as the card in the chat and the Findings tab list them. Severity, file:line, the text and its evidence.
export function findingRows(pr) {
  return (pr?.findings ?? []).map((f) => ({ sev: f.severity ?? (f.kind === "must-fix" ? "major" : f.kind === "suggestion" ? "minor" : "nit"),
    where: f.file ? (f.line != null ? `${f.file}:${f.line}` : f.file) : null, file: f.file ?? null, text: f.text, evidence: f.evidence ?? null, vote: f.vote ?? null, old: f.preexisting === true }));
}
// Findings verify dropped: the file never carries them today (the reviewer leaves them out), so this is [] unless a later daemon adds `dropped`.
export const droppedRows = (pr) => (Array.isArray(pr?.dropped) ? pr.dropped.map((f) => ({ sev: f.severity ?? "nit", where: f.file ? (f.line != null ? `${f.file}:${f.line}` : f.file) : null, text: f.text, why: f.evidence ?? f.reason ?? null })) : []);

// The high-risk explanation, only when the PR's level is above low.
export function levelNote(pr) {
  const lv = levelOf(pr);
  if (!lv || lv === "low") return null;
  const out = pr?.output ?? null;
  return `At ${lv} risk ${out === "submit" ? "review.levels says submit, but a submit review never approves: an Approve verdict goes out as Comment" : "the review is only a pending review on GitHub, and a submit review would never approve: an Approve verdict goes out as Comment (Approve is for low risk only)"}. Nothing is posted as a review until you open the PR and submit.`;
}

// The Your move card: which one shows and its buttons. `live`: a session of the reviewer is open to talk to.
// Each button: { id, label, tone, enabled, tip, cmd | url | file | action }.
export function reviewMove(t, pr, state, { live = false } = {}) {
  const slug = pr ? `${pr.repo}#${pr.number}` : (reviewKeyOf(t) ? `${reviewKeyOf(t).slug}#${reviewKeyOf(t).number}` : null);
  if (state === "queued") {
    const b = pr?.budget;
    const left = b && b.short_by != null ? Math.max(0, b.estimate - b.short_by) : null;
    return { kind: "fit", title: "Nothing is running. This review has not started.",
      why: b && b.fits === false
        ? `The estimate is ${compact(b.estimate)} tokens and ${overLabel(b.over)} has ${compact(left)} left, so it is short by ${compact(b.short_by ?? 0)}. A PR that does not fit does not start on its own.`
        : "Nothing started it. Start it with Run it anyway.",
      buttons: [
        { id: "anyway", label: "Run it anyway", tone: "primary", enabled: Boolean(slug), cmd: slug ? ["review", "run", slug, "--anyway"] : null, tip: slug ? `factory review run ${slug} --anyway: skips the day's and the plan's budget hold` : "no PR named in the title" },
        { id: "wait", label: "Wait for the reset", enabled: true, tip: "Nothing to run: with review.auto_start on, the daemon starts it once it fits. The reset time is not in reviews.json." },
        { id: "skip", label: "Skip this PR", enabled: false, tip: "No factory command skips a queued PR yet. `factory review approve` approves it on GitHub, which is not the same." },
      ],
      next: "Running it anyway spends from the same 5-hour window your tickets share." };
  }
  if (state === "ready") {
    const fs = pr?.findings ?? [];
    const rules = [
      { text: fs.length ? `${fs.length} finding${fs.length === 1 ? "" : "s"}` : "no findings", ok: true },
      ...(fs.length ? [{ text: "every finding has evidence", ok: fs.every((f) => typeof f.evidence === "string" && f.evidence.length > 0) }] : []),
      ...(pr?.verdict ? [{ text: `verdict ${verdictText(pr)}`, ok: true }] : []),
    ];
    return { kind: "ready", title: `Nothing is running. Your review is ready${pr?.pending_review ? ", pending on GitHub" : ""}.`,
      why: `it goes out as you. ${levelNote(pr) ?? "Nothing reaches the PR's author until you submit."}`.trim(),
      rules,
      buttons: [
        { id: "open", label: "Open PR to submit", tone: "primary", enabled: Boolean(pr?.url), url: pr?.url ?? null, tip: pr?.url ?? "no PR address" },
        { id: "edit", label: "Edit findings", key: "o", enabled: true, file: "REVIEW-DRAFT.md", tip: "REVIEW-DRAFT.md: the full record, noise included" },
        { id: "recheck", label: "Ask the reviewer to re-check…", enabled: live, prefill: "Re-check: ", tip: live ? "Fills the message box" : "The reviewer's session has ended: nothing live to ask" },
        { id: "dismiss", label: "Dismiss", enabled: !["merged", "closed"].includes(t?.state), action: { kind: "drop" }, tip: "factory drop: closes this ticket; nothing is posted" },
      ],
      next: "The Reviews page reads the same review. Dismiss closes the ticket without posting anything." };
  }
  return null;
}

// The run panel's tabs for a review ticket (⌘⌥1–6 pick them in this order).
export const REVIEW_RUN_TABS = [
  { id: "blueprint", title: "Blueprint" }, { id: "activity", title: "Activity" }, { id: "brief", title: "The PR" },
  { id: "findings", title: "Findings" }, { id: "sessions", title: "Sessions" }, { id: "changes", title: "Changes" },
];
export const reviewTab = (id) => REVIEW_RUN_TABS.find((x) => x.id === id) ?? REVIEW_RUN_TABS[0];

// The PR tab: what the PR is, in the daemon's words. The author's description is the section of INTENT.md the daemon wrote.
export function prFacts(pr, intake) {
  if (!pr) return null;
  const desc = section(intake, /^PR description/i);
  const lv = levelOf(pr);
  return {
    title: pr.title, author: `@${pr.author}`, seen: pr.requested_at, url: pr.url, desc: desc ? (/```[^\n]*\n([\s\S]*?)\n```/.exec(desc)?.[1] ?? desc).trim() || null : null, summary: pr.summary ?? null,
    risk: { score: pr.risk.score, level: lv, reasons: pr.risk.reasons },
    checks: (pr.checks ?? []).map((c) => ({ name: c.name, ok: c.status === "pass", detail: c.detail ?? null })),
    meaning: levelNote(pr) ?? `Low risk: a small, safe-looking change. Whether its review is only a pending review is review.levels.low.output; Approve is allowed at this level only.`,
  };
}

// The Changes tab: the PR's files from `factory diff` (the ticket's worktree is the PR's head), each with how many findings name it.
export function changedFiles(diff, pr) {
  const fs = findingRows(pr);
  return (diff?.files ?? []).map((f) => ({ ...f, findings: fs.filter((x) => x.file === f.path).length }));
}

// The sidebar's second line for a review ticket, from status.json alone (the sidebar does not read reviews.json).
export function reviewLine(t) {
  const state = reviewState(t);
  if (state === "ready") return "review ready · waiting for you to submit";
  if (state === "working") return [t.agent, t.stage].filter(Boolean).join(" · ") || "starting";
  if (state === "queued") return t.detail ?? "queued · not started";
  if (state === "stopped") return `parked${t.stage ? ` in ${t.stage}` : ""} · ${t.detail ?? "stuck"}`;
  return t.state;
}
// The sidebar's first line for a review ticket: no #id, "Review owner/repo#n title".
export function reviewRowTitle(t) {
  const k = reviewKeyOf(t);
  return k ? `Review ${k.slug}#${k.number} ${k.title}` : null;
}
