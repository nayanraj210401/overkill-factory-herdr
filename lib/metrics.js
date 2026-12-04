// metrics.json (daemon/metrics.ts writes it) and the words the Metrics page puts on it.
import { compact } from "./model.js";

export function validateMetrics(doc) {
  if (!doc || typeof doc.ranges !== "object" || !doc.ranges) return ["needs {ranges}"];
  const errors = [];
  for (const [k, r] of Object.entries(doc.ranges)) {
    if (!r?.headline || !Array.isArray(r.days) || !Array.isArray(r.merged_per_day) || r.merged_per_day.length !== r.days.length) errors.push(`ranges.${k}: needs headline, days and merged_per_day of the same length`);
    for (const h of ["time_to_pr_min", "cost_per_pr_usd", "interactions_per_pr", "revert_rate"])
      if (!Array.isArray(r?.headline?.[h]) || r.headline[h].length !== 2) errors.push(`ranges.${k}.headline.${h}: needs [now, before]`);
  }
  for (const [k, r] of Object.entries(doc.ranges)) errors.push(...qualityErrors(k, r));
  const a = doc.agreement;
  if (a != null) {
    if (a.rate !== null && typeof a.rate !== "number") errors.push("agreement.rate: a share, or null before the first run");
    for (const k of ["examples", "agreed", "failed", "min"]) if (typeof a[k] !== "number") errors.push(`agreement.${k}: needs a number`);
    if (typeof a.ok !== "boolean" || typeof a.why !== "string" || !Array.isArray(a.by_verdict)) errors.push("agreement: needs ok, why and by_verdict");
  }
  for (const [k, r] of Object.entries(doc.ranges)) {
    if (r?.target == null) continue; // from before the Learning tab
    if (typeof r.target.name !== "string" || !Array.isArray(r.target.value) || r.target.value.length !== 2 || !r.target.value.every(numOrNull)) errors.push(`ranges.${k}.target: needs name and value [now, before], each a number or null`);
    if (!Array.isArray(r.target_per_day) || r.target_per_day.length !== r.days?.length || !Array.isArray(r.shifts_per_day) || r.shifts_per_day.length !== r.days?.length) errors.push(`ranges.${k}: needs target_per_day and shifts_per_day, one per day`);
  }
  if (doc.learning != null) errors.push(...learningErrors(doc.learning));
  for (const [k, r] of Object.entries(doc.ranges)) if (r?.reviews != null) errors.push(...reviewErrors(k, r));
  for (const [k, r] of Object.entries(doc.ranges)) if (r?.records != null) errors.push(...recordErrors(k, r.records));
  if (doc.attention != null && !numOrNull(doc.attention.review_minutes_per_day)) errors.push("attention.review_minutes_per_day: a number, or null");
  return errors;
}

// A range's reviews (daemon/review-outcomes.ts reviewMetrics): what became of the comments and verdicts you sent.
// Optional: a metrics.json from before the Reviews tab has none.
function reviewErrors(k, r) {
  const v = r.reviews, at = `ranges.${k}.reviews`;
  const errors = [];
  for (const n of ["total", "settled", "kept", "edited", "deleted", "accepted", "pushed_back"]) if (!num(v.comments?.[n])) errors.push(`${at}.comments.${n}: needs a number`);
  for (const n of ["total", "agreed", "changed", "missed"]) if (!num(v.verdicts?.[n])) errors.push(`${at}.verdicts.${n}: needs a number`);
  if (!numOrNull(v.verdicts?.rate)) errors.push(`${at}.verdicts.rate: a share, or null`);
  if (!num(v.reviews) || !numOrNull(v.cost_per_review?.tokens) || !num(v.cost_per_review?.reviews)) errors.push(`${at}: needs reviews and cost_per_review {tokens, reviews}`);
  if (!Array.isArray(v.minutes_per_day) || v.minutes_per_day.length !== r.days?.length || !v.minutes_per_day.every(num)) errors.push(`${at}.minutes_per_day: needs one number per day`);
  if (v.minutes_cap != null && !num(v.minutes_cap)) errors.push(`${at}.minutes_cap: a number, or absent`);
  return errors;
}

// A range's records (daemon/records.ts): cost, attention, quality and stuck time computed from rows.
// Optional: a metrics.json from before them has none; one that has them must have them whole.
function recordErrors(k, v) {
  const at = `ranges.${k}.records`;
  const errors = [];
  if (!num(v.cost?.total_usd) || !numOrNull(v.cost?.per_pr_usd) || !Array.isArray(v.cost?.per_ticket) || !Array.isArray(v.cost?.per_step)) errors.push(`${at}.cost: needs total_usd, per_pr_usd (or null), per_ticket and per_step`);
  for (const n of ["merged", "actions", "decisions", "messages", "answers"]) if (!num(v.attention?.[n])) errors.push(`${at}.attention.${n}: needs a number`);
  if (!numOrNull(v.attention?.per_merged)) errors.push(`${at}.attention.per_merged: a number, or null`);
  for (const n of ["first_ci_green", "comments_per_pr", "babysit_per_ticket", "conflicts_per_ticket"]) if (!numOrNull(v.quality?.[n])) errors.push(`${at}.quality.${n}: a number, or null`);
  for (const n of ["prs", "comments", "active_tickets", "babysit_runs", "conflicts", "merged", "reverted"]) if (!num(v.quality?.[n])) errors.push(`${at}.quality.${n}: needs a number`);
  if (!num(v.stuck?.total_min) || !num(v.stuck?.tickets) || !Array.isArray(v.stuck?.per_ticket)) errors.push(`${at}.stuck: needs total_min, tickets and per_ticket`);
  return errors;
}

// The records tiles: what the rows say about cost, your attention, quality and stuck time. "–" with nothing to measure.
export function recordTiles(r) {
  const v = r?.records;
  if (!v) return [];
  const f = (n, fmt) => (n == null ? "–" : fmt(n));
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
  return [
    { label: "Cost per PR", value: f(v.cost.per_pr_usd, usd), sub: `${usd(v.cost.total_usd)} spent, ${plural(v.cost.prs, "linked PR")}` },
    { label: "Your actions per merge", value: f(v.attention.per_merged, (n) => String(n)), sub: `${v.attention.actions} actions, ${v.attention.merged} merged, ${plural(v.attention.answers, "answer")}` },
    { label: "First CI green", value: f(v.quality.first_ci_green, pct), sub: `${plural(v.quality.prs, "PR")}, ${v.quality.comments} review comments` },
    { label: "Stuck", value: minutes(v.stuck.total_min), sub: `${plural(v.stuck.tickets, "ticket")} with no run or action` },
    { label: "Babysit runs per ticket", value: f(v.quality.babysit_per_ticket, (n) => String(n)), sub: `${v.quality.babysit_runs} runs over ${plural(v.quality.active_tickets, "active ticket")}` },
    { label: "Conflicts per ticket", value: f(v.quality.conflicts_per_ticket, (n) => String(n)), sub: `${plural(v.quality.conflicts, "conflict")}, ${v.quality.reverted} of ${v.quality.merged} merged reverted` },
  ];
}

// The Reviews tab's tiles. Shares are of the comments whose outcome is known; "–" before any.
export function reviewTiles(r) {
  const v = r?.reviews;
  if (!v) return [];
  const c = v.comments, share = (n) => (c.settled ? pct(n / c.settled) : "–");
  const sub = (n, what) => `${n} of ${c.settled} ${what}`;
  return [
    { label: "Kept unchanged", value: share(c.kept + c.accepted), sub: sub(c.kept + c.accepted, "comments") },
    { label: "Accepted", value: share(c.accepted), sub: `${c.accepted} fixed in a later commit` },
    { label: "Pushed back", value: share(c.pushed_back), sub: `${c.pushed_back} the author disagreed with` },
    { label: "Edited or deleted", value: share(c.edited + c.deleted), sub: `${c.edited} edited, ${c.deleted} deleted by you` },
    { label: "Missed", value: String(v.verdicts.missed), sub: `${v.verdicts.missed} of ${v.verdicts.total} reviews passed a PR a fix later hit` },
    { label: "Verdict agreement", value: v.verdicts.rate == null ? "–" : pct(v.verdicts.rate), sub: `${v.verdicts.agreed} agreed, ${v.verdicts.changed} changed` },
    { label: "Cost per review", value: v.cost_per_review.tokens == null ? "–" : `${compact(v.cost_per_review.tokens)} tokens`, sub: `over ${v.cost_per_review.reviews} review${v.cost_per_review.reviews === 1 ? "" : "s"}` },
  ];
}

// The Quality tab's series (comments, change requests, CI, recent PRs). All optional: a metrics.json
// from before they existed has none of them and is still valid; one that has them must have them whole.
function qualityErrors(k, r) {
  const errors = [];
  const h = r?.headline ?? {};
  for (const n of ["comments_per_pr", "change_requests_per_pr", "tool_calls_per_pr", "ci_pass_rate"])
    if (h[n] != null && (!Array.isArray(h[n]) || h[n].length !== 2 || !h[n].every(numOrNull))) errors.push(`ranges.${k}.headline.${n}: needs [now, before], each a number or null`);
  for (const n of ["comments_per_day", "change_requests_per_day", "ci_pass_rate_per_day", "ci_failures_per_day", "tool_calls_per_day", "tool_output_kb_per_day"])
    if (r?.[n] != null && (!Array.isArray(r[n]) || r[n].length !== r.days?.length || !r[n].every(numOrNull))) errors.push(`ranges.${k}.${n}: needs one number (or null) per day`);
  if (r?.ci_by_check != null && (!Array.isArray(r.ci_by_check) || !r.ci_by_check.every((c) => typeof c?.name === "string" && num(c.fails) && num(c.rate)))) errors.push(`ranges.${k}.ci_by_check: needs a list of {name, fails, rate}`);
  if (r?.recent_prs != null && (!Array.isArray(r.recent_prs) || !r.recent_prs.every((p) => num(p?.ticket) && typeof p?.title === "string" && typeof p?.blueprint === "string" && num(p?.comments) && num(p?.change_requests) && num(p?.rounds) && (p.ci_pass === null || typeof p.ci_pass === "boolean") && typeof p?.first_try === "boolean" && typeof p?.reverted === "boolean")))
    errors.push(`ranges.${k}.recent_prs: needs a list of {ticket, pr, title, blueprint, comments, change_requests, rounds, ci_pass, first_try, reverted}`);
  return errors;
}

// metrics.json's learning (daemon/experiments.ts): what the Learning tab reads. Values are
// any JSON (a model ID, "60%", null for the file's value unset).
const num = (v) => typeof v === "number" && Number.isFinite(v);
const numOrNull = (v) => v === null || num(v);
const toks = (t) => t && num(t.input) && num(t.output);
function learningErrors(l) {
  const errors = [];
  if (typeof l.target !== "string") errors.push("learning.target: needs the learn.target");
  if (l.hold !== null && typeof l.hold !== "string") errors.push("learning.hold: why experiments are held, or null");
  if (!num(l.warmup?.merged) || !num(l.warmup?.needed)) errors.push("learning.warmup: needs merged and needed");
  if (!toks(l.budget?.spent) || (l.budget.cap !== null && !toks(l.budget.cap))) errors.push("learning.budget: needs spent {input, output} and cap, or null");
  for (const k of ["experiments", "overrides", "shifts"]) if (!Array.isArray(l[k])) errors.push(`learning.${k}: needs a list`);
  if (l.upkeep != null && (!num(l.upkeep.merged) || !num(l.upkeep.retired) || (l.upkeep.last !== null && typeof l.upkeep.last?.at !== "string")))
    errors.push("learning.upkeep: needs merged, retired and last ({at, merged, retired} or null)");
  (Array.isArray(l.experiments) ? l.experiments : []).forEach((e, i) => {
    const at = `learning.experiments[${i}]`;
    if (typeof e?.key !== "string" || typeof e?.context !== "string") errors.push(`${at}: needs key and context`);
    if (!("current" in (e ?? {})) || typeof e?.decided !== "boolean" || !num(e?.outcomes) || !numOrNull(e?.epsilon)) errors.push(`${at}: needs current, decided, outcomes and epsilon`);
    if (!Array.isArray(e?.arms) || !e.arms.length) { errors.push(`${at}.arms: needs a list`); return; }
    e.arms.forEach((a, j) => {
      if (!num(a?.pulls) || !num(a?.pending) || !num(a?.n) || !numOrNull(a?.mean) || !numOrNull(a?.first_try) || !numOrNull(a?.revert_rate)) errors.push(`${at}.arms[${j}]: needs pulls, pending, n, and mean, first_try, revert_rate (or null)`);
      if (!["ok", "below", "unknown"].includes(a?.floor) || typeof a?.in_force !== "boolean") errors.push(`${at}.arms[${j}]: needs floor (ok, below, unknown) and in_force`);
    });
  });
  (Array.isArray(l.overrides) ? l.overrides : []).forEach((o, i) => {
    if (!num(o?.id) || typeof o?.key !== "string" || typeof o?.since !== "string" || typeof o?.from_experiment !== "boolean") errors.push(`learning.overrides[${i}]: needs id, key, value, since and from_experiment`);
  });
  if (l.runs != null && !Array.isArray(l.runs)) errors.push("learning.runs: needs a list");
  for (const [i, r] of (l.runs ?? []).entries()) if (!num(r?.id) || typeof r?.started_at !== "string" || typeof r?.model !== "string" || typeof r?.status !== "string" || !num(r?.tokens_in) || !num(r?.tokens_out) || !num(r?.proposals) || !num(r?.merged))
    errors.push(`learning.runs[${i}]: needs id, started_at, model, status, merged, tokens_in, tokens_out and proposals`);
  if (l.lessons != null && !Array.isArray(l.lessons)) errors.push("learning.lessons: needs a list");
  (Array.isArray(l.lessons) ? l.lessons : []).forEach((x, i) => {
    if (!num(x?.id) || typeof x?.area !== "string" || typeof x?.text !== "string" || !num(x?.hits)) errors.push(`learning.lessons[${i}]: needs id, area, text and hits`);
  });
  (Array.isArray(l.shifts) ? l.shifts : []).forEach((s, i) => {
    if (typeof s?.at !== "string" || typeof s?.key !== "string" || typeof s?.context !== "string" || typeof s?.why !== "string" || (s.override !== null && !num(s.override))) errors.push(`learning.shifts[${i}]: needs at, key, context, from, to, override (or null) and why`);
  });
  return errors;
}

// The agreement card: the rate against the bar, what it allows while you're away, and
// the rate per verdict you gave.
export function agreementCard(a) {
  if (!a || a.rate == null) return { value: "–", sub: `Not measured yet. factory agreement re-judges your past review comments.`, rows: [] };
  return {
    value: pct(a.rate),
    sub: `${a.agreed} of ${a.examples} comments${a.failed ? ` (${a.failed} unanswered)` : ""} with ${a.model}, ${a.at.slice(0, 10)}; bar ${pct(a.min)}. Pushbacks while away: ${a.ok ? "allowed" : "off"}`,
    rows: a.by_verdict.map((v) => [`You said ${v.verdict === "pushback" ? "push back" : v.verdict}`, `${v.agreed} of ${v.examples}`]),
  };
}

export const minutes = (m) => (m >= 60 * 24 ? `${(m / 1440).toFixed(1)}d` : m >= 60 ? `${(m / 60).toFixed(1)}h` : `${Math.round(m)}m`);
const usd = (n) => `$${n.toFixed(2)}`;
const pct = (n) => `${Math.round(n * 100)}%`;

// The four tiles: a value, and a line comparing it with the period before.
export function headlineTiles(r, days) {
  const h = r.headline;
  const cmp = ([now, before], fmt, lowerIsBetter = true) => {
    if (!before) return `no PRs the ${days} days before`;
    if (now === before) return `same as the ${days} days before`;
    return `${(now < before) === lowerIsBetter ? "better" : "worse"} than ${fmt(before)}`;
  };
  return [
    { label: "Time to PR", value: r.prs_opened ? minutes(h.time_to_pr_min[0]) : "–", sub: cmp(h.time_to_pr_min, minutes) },
    { label: "Cost per PR", value: r.prs_opened ? usd(h.cost_per_pr_usd[0]) : "–", sub: cmp(h.cost_per_pr_usd, usd) },
    { label: "Interactions / PR", value: r.prs_opened ? String(h.interactions_per_pr[0]) : "–", sub: cmp(h.interactions_per_pr, String) },
    { label: "Revert rate", value: pct(h.revert_rate[0]), sub: `${r.quality.reduce((a, q) => a + q.reverted, 0)} of ${r.prs_merged} merged PRs` },
  ];
}

// The charts, one spec per card: the daemon renders each as an SVG (daemon/charts.ts) and the
// page shows it under a headline and a legend made from the same spec. A value of null is a day
// with nothing to measure (no PR opened, nothing merged): the line breaks there. kind "line"
// overlays its series; "stacked" stacks parts of a whole. ref is a dashed level (a budget).

// A chart's drawn size: about half the Metrics page, so the page scales it little either way.
export const CHART = { w: 520, h: 180 };

// Categorical colours in a fixed order (series i takes slot i), stepped for each appearance:
// the dataviz reference palette, whose adjacent pairs pass the colour-blind checks in both.
export const PALETTE = {
  light: ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4"],
  dark: ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181"],
};

const sum = (xs) => xs.reduce((a, b) => a + (b ?? 0), 0);

// Spend by agent or model per day: the four biggest, the rest folded into "Other".
function fold(parts) {
  const sorted = [...parts].sort((a, b) => sum(b.values) - sum(a.values));
  if (sorted.length <= 5) return sorted;
  const rest = sorted.slice(4);
  return [...sorted.slice(0, 4), { name: "Other", values: rest[0].values.map((_, i) => sum(rest.map((p) => p.values[i]))) }];
}

// Every chart a range has data for, in page order. A metrics.json from before a series
// existed simply has fewer charts.
export function chartsFor(r) {
  const days = r.days;
  const out = [];
  const add = (c) => {
    if (c.series.every((s) => Array.isArray(s.values) && s.values.length === days.length)) out.push({ days, kind: "line", ...c });
  };
  const merged = sum(r.merged_per_day);
  add({ id: "time-to-pr", tab: "Throughput", title: "Time to PR, median", unit: "min", value: r.prs_opened ? minutes(r.headline.time_to_pr_min[0]) : "–", note: `${r.prs_opened} PRs opened`,
    series: [{ name: "Time to PR", values: r.time_to_pr_per_day }] });
  add({ id: "prs", tab: "Throughput", title: "PRs opened and merged", unit: "count", value: String(r.prs_merged), note: `merged, ${r.prs_opened} opened`,
    series: [{ name: "Opened", values: r.opened_per_day }, { name: "Merged", values: r.merged_per_day }] });
  add({ id: "interactions", tab: "Throughput", title: "Human interactions per PR", unit: "count", value: r.prs_opened ? String(r.headline.interactions_per_pr[0]) : "–", note: "lower means more hands-off",
    series: [{ name: "Interactions per PR", values: r.interactions_per_day }] });
  add({ id: "spend", tab: "Cost", title: "Spend per day", unit: "usd", value: usd(sum(r.usd_per_day) + sum(r.learning_usd_per_day ?? [])), note: `work and learning, in ${days.length} days`,
    series: (Array.isArray(r.learning_usd_per_day) ? [{ name: "Work", values: r.usd_per_day }, { name: "Learning", values: r.learning_usd_per_day }] : [{ name: "Spend", values: r.usd_per_day }]) });
  const cap = r.tokens_in_cap ?? null;
  add({ id: "tokens", tab: "Cost", title: "Input tokens per day", unit: "tokens", value: compact(sum(r.tokens_in_per_day ?? [])), note: cap ? `daily budget ${compact(cap)}` : "no daily budget set",
    series: (Array.isArray(r.learning_tokens_in_per_day) ? [{ name: "Work", values: r.tokens_in_per_day }, { name: "Learning", values: r.learning_tokens_in_per_day }] : [{ name: "Input tokens", values: r.tokens_in_per_day }]), ...(cap ? { ref: { name: "Daily budget", value: cap } } : {}) });
  for (const [id, key, title, what] of [["by-agent", "usd_by_agent_per_day", "Spend by agent", "agents"], ["by-model", "usd_by_model_per_day", "Spend by model", "models"]]) {
    if (!Array.isArray(r[key])) continue;
    const parts = fold(r[key]);
    add({ id, tab: "Cost", title, unit: "usd", kind: "stacked", value: usd(sum(parts.map((p) => sum(p.values)))), note: parts.length ? `${parts.length} ${what}` : "nothing spent yet",
      series: parts.length ? parts : [{ name: "Spend", values: days.map(() => 0) }] });
  }
  // Tool calls (daemon/toolcalls.ts): a metrics.json from before them has none of these cards.
  add({ id: "tool-calls", tab: "Throughput", title: "Tool calls per PR", unit: "count", value: r.headline.tool_calls_per_pr?.[0] == null ? "–" : String(r.headline.tool_calls_per_pr[0]), note: "lower means fewer round trips",
    series: [{ name: "Tool calls per PR", values: r.tool_calls_per_day }] });
  add({ id: "tool-output", tab: "Cost", title: "Tool output per day (KB)", unit: "count", value: `${Math.round(sum(r.tool_output_kb_per_day ?? []))} KB`, note: "what tool results added to the agents' context",
    series: [{ name: "Tool output (KB)", values: r.tool_output_kb_per_day }] });
  if (Array.isArray(r.calls_by_tool_per_day)) {
    const parts = fold(r.calls_by_tool_per_day);
    add({ id: "calls-by-tool", tab: "Cost", title: "Tool calls by tool", unit: "count", kind: "stacked", value: String(sum(parts.map((p) => sum(p.values)))), note: parts.length ? `${parts.length} tools` : "no calls recorded yet",
      series: parts.length ? parts : [{ name: "Calls", values: days.map(() => 0) }] });
  }
  add({ id: "reverts", tab: "Quality", title: "Revert rate", unit: "pct", value: pct(r.headline.revert_rate[0]), note: `of ${r.prs_merged} merged PRs`,
    series: [{ name: "Revert rate", values: r.revert_rate_per_day }] });
  const firstTry = merged && r.first_try_per_day ? sum(r.first_try_per_day.map((x, i) => (x ?? 0) * r.merged_per_day[i])) / merged : null;
  add({ id: "first-try", tab: "Quality", title: "First-try pass rate", unit: "pct", value: firstTry == null ? "–" : pct(firstTry), note: "merged with no retry",
    series: [{ name: "First-try pass rate", values: r.first_try_per_day }] });
  // CI and review pressure (a metrics.json from before them has none of the series, so none of the cards).
  const val = (h) => (h?.[0] == null ? "–" : String(h[0]));
  const ci = r.headline.ci_pass_rate?.[0];
  add({ id: "ci-pass-rate", tab: "Quality", title: "CI pass rate", unit: "pct", value: ci == null ? "–" : pct(ci), note: "PRs whose checks all passed",
    series: [{ name: "CI pass rate", values: r.ci_pass_rate_per_day }] });
  add({ id: "ci-failures", tab: "Quality", title: "CI failures per day", unit: "count", value: String(sum(r.ci_failures_per_day ?? [])), note: "failing checks seen, every poll counted",
    series: [{ name: "Failing checks", values: r.ci_failures_per_day }] });
  add({ id: "comments-per-pr", tab: "Quality", title: "Review comments per PR", unit: "count", value: val(r.headline.comments_per_pr), note: "mean over PRs opened that day",
    series: [{ name: "Comments per PR", values: r.comments_per_day }] });
  add({ id: "change-requests", tab: "Quality", title: "Change requests per PR", unit: "count", value: val(r.headline.change_requests_per_pr), note: "reviews that asked for changes",
    series: [{ name: "Change requests per PR", values: r.change_requests_per_day }] });
  if (r.reviews) {
    const cap = r.reviews.minutes_cap ?? null;
    add({ id: "review-minutes", tab: "Reviews", title: "Your review minutes per day", unit: "min", value: String(sum(r.reviews.minutes_per_day)),
      note: `${cap ? `against ${cap} a day` : "no attention.review_minutes_per_day set"}; time from pending to submitted, at most 20 a review`,
      series: [{ name: "Review minutes", values: r.reviews.minutes_per_day }], ...(cap ? { ref: { name: "Daily limit", value: cap } } : {}) });
  }
  if (r.target && Array.isArray(r.target_per_day) && Array.isArray(r.shifts_per_day)) {
    const marks = r.shifts_per_day.flatMap((n, i) => (n > 0 ? [i] : []));
    const shifts = sum(r.shifts_per_day);
    add({ id: "target", tab: "Learning", title: `${targetLabel(r.target.name)}, daily mean`, unit: TARGETS[r.target.name]?.unit ?? "count",
      value: targetValue(r.target.name, r.target.value[0]), note: shifts ? `${shifts} tuning shift${shifts === 1 ? "" : "s"}, the dotted lines` : "no tuning shift in range",
      series: [{ name: targetLabel(r.target.name), values: r.target_per_day }], ...(marks.length ? { marks } : {}) });
  }
  return out;
}

// One row of the Recent PRs list: what the page prints, worst problems first in the colours' order.
export function prRow(p) {
  const bits = [`#${p.pr ?? p.ticket}`, p.title, p.blueprint, `${p.comments} comment${p.comments === 1 ? "" : "s"}`, `${p.change_requests} change request${p.change_requests === 1 ? "" : "s"}`, `${p.rounds} round${p.rounds === 1 ? "" : "s"}`,
    p.ci_pass == null ? "CI –" : p.ci_pass ? "CI pass" : "CI fail", p.first_try ? "first try" : "retried"];
  if (p.reverted) bits.push("reverted");
  return { ticket: p.ticket, text: bits.join(" · "), bad: p.reverted || p.ci_pass === false };
}

// learn.target's names, units and formats. Better lower, except where `higher` says otherwise (ci_pass_rate).
export const TARGETS = {
  cost_per_pr: { label: "Cost per PR", unit: "usd", fmt: usd },
  time_to_pr: { label: "Time to PR", unit: "min", fmt: minutes },
  interactions_per_pr: { label: "Interactions per PR", unit: "count", fmt: (n) => String(+n.toFixed(1)) },
  review_rounds_per_pr: { label: "Review rounds per PR", unit: "count", fmt: (n) => String(+n.toFixed(1)) },
  tool_calls_per_pr: { label: "Tool calls per PR", unit: "count", fmt: (n) => String(Math.round(n)) },
  ci_pass_rate: { label: "CI pass rate", unit: "pct", fmt: pct, higher: true },
};
export const higherIsBetter = (name) => TARGETS[name]?.higher === true;
export const targetLabel = (name) => TARGETS[name]?.label ?? name;
export const targetValue = (name, v) => (v == null ? "–" : (TARGETS[name]?.fmt ?? ((n) => String(+n.toFixed(2))))(v));

// The path image() takes for a chart file. Herdr loads images only by a path inside its own
// folder (~/.config/herdr-app), never an absolute one: the sample data lives there, and a real
// factory's charts are reached through the link the daemon keeps at factory-charts/<factory>.
export function chartAsset(root, appHome, file) {
  if (root.startsWith(`${appHome}/`)) return `${root.slice(appHome.length + 1)}/charts/${file}`;
  return `factory-charts/${root.split("/").filter(Boolean).at(-1)}/${file}`;
}

// What each card on a tab shows: the headline, a legend (each series with its colour in this
// appearance; none for a single series, whose title names it) and the image for this range
// and appearance (null until the daemon has drawn it).
export function chartCards(doc, range, tab, mode, asset) {
  return chartsFor(doc.ranges[range]).filter((c) => c.tab === tab).map((c) => {
    const file = doc.charts?.[range]?.[c.id]?.[mode];
    const legend = c.series.length > 1 || c.ref ? c.series.map((s, i) => ({ name: s.name, color: PALETTE[mode][i] })) : [];
    if (c.ref) legend.push({ name: c.ref.name, color: null });
    return { id: c.id, title: c.title, value: c.value, note: c.note, legend, series: c.series, image: file ? asset(file) : null };
  });
}
