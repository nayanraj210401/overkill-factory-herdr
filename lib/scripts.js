// scripts.json (daemon/scriptspage.ts writes it): the Scripts page's one data source.
import { age } from "./sidebar.js";
const num = (v) => typeof v === "number" && Number.isFinite(v);
const numOrNull = (v) => v === null || num(v);
const STATES = ["trial", "live", "archived"];
const ASK_STATES = ["open", "delivered", "done"];
const JOB_STATUS = ["queued", "running", "held", "done", "failed"];
const costOk = (c) => !!c && ["input", "output", "runs"].every((k) => num(c[k])) && numOrNull(c.usd ?? null);
const askErrors = (at, a) => (a === null ? [] : !a || !num(a.id) || typeof a.text !== "string" || !ASK_STATES.includes(a.state) ? [`${at}: needs {id, to, text, state} or null`] : []);

export function validateScriptsPage(doc) {
  if (!doc || typeof doc !== "object" || typeof doc.at !== "string") return ["needs {at, auto_create, totals, budget, scripts, candidates, jobs, decisions}"];
  const errors = [];
  if (!["off", "read", "all"].includes(doc.auto_create)) errors.push("auto_create: needs off, read or all (scripts.auto_create)");
  const t = doc.totals;
  for (const k of ["scripts_in_use", "calls_saved", "output_saved_kb", "runs", "misses", "candidates"]) if (!num(t?.[k])) errors.push(`totals.${k}: needs a number`);
  if (!Array.isArray(t?.calls_per_ticket) || t.calls_per_ticket.length !== 2 || !t.calls_per_ticket.every(numOrNull)) errors.push("totals.calls_per_ticket: needs [now, before], each a number or null");
  if (!num(t?.build_tokens_30d)) errors.push("totals.build_tokens_30d: needs a number");
  const b = doc.budget;
  if (b !== null && (!b || typeof b !== "object" || typeof b.resets_at !== "string" || !b.spent || !Array.isArray(b.by_script) || !b.by_script.every((x) => typeof x?.name === "string" && num(x.input) && num(x.output)))) errors.push("budget: needs the scripts budget {limit, spent, left, resets_at, by_script: [{name, input, output}]}, or null");
  for (const [i, s] of (Array.isArray(doc.scripts) ? doc.scripts : []).entries()) {
    const at = `scripts[${i}]`;
    if (typeof s?.name !== "string" || !["repo", "global"].includes(s.scope) || !STATES.includes(s.state)) { errors.push(`${at}: needs name, scope and state`); continue; }
    for (const k of ["runs", "errors", "calls_saved", "misses"]) if (!num(s[k])) errors.push(`${at}.${k}: needs a number`);
    for (const k of ["avg_output_kb", "output_saved_kb", "adoption"]) if (!numOrNull(s[k])) errors.push(`${at}.${k}: a number, or null`);
    if (!Array.isArray(s.daily) || !s.daily.every((d) => typeof d?.day === "string" && num(d.runs) && num(d.misses))) errors.push(`${at}.daily: needs {day, runs, misses} each`);
    if (!Array.isArray(s.replaces) || !s.replaces.every((r) => typeof r?.label === "string" && numOrNull(r.avg_output_kb))) errors.push(`${at}.replaces: needs {label, avg_output_kb} each`);
    if (s.brief !== null && (!Array.isArray(s.brief) || s.brief.length !== 3)) errors.push(`${at}.brief: three lines, or null when archived`);
    if (typeof s.source !== "string" || !Array.isArray(s.recent_runs) || !Array.isArray(s.history?.decisions) || !Array.isArray(s.history?.events)) errors.push(`${at}: needs source, recent_runs and history {decisions, events}`);
    if (!costOk(s.cost?.build) || !costOk(s.cost?.fix) || !num(s.cost?.total_tokens)) errors.push(`${at}.cost: needs {build, fix, total_tokens}, build and fix each {input, output, usd, runs}`);
    if (s.params !== null && !(Array.isArray(s.params) && s.params.every((p) => typeof p?.name === "string" && typeof p.meaning === "string"))) errors.push(`${at}.params: needs [{name, meaning}], or null`);
    if (s.output !== null && typeof s.output !== "string") errors.push(`${at}.output: needs a string, or null`);
    for (const d of s.history?.decisions ?? []) errors.push(...askErrors(`${at}.history.decisions.ask`, d.ask ?? null));
  }
  if (!Array.isArray(doc.scripts)) errors.push("scripts: needs a list");
  for (const [i, c] of (Array.isArray(doc.candidates) ? doc.candidates : []).entries())
    if (typeof c?.intent !== "string" || !num(c.tickets) || !num(c.runs) || !["new", "asked", "building", "dismissed"].includes(c.state) || typeof c.dependent !== "boolean" || !num(c.id) || !Array.isArray(c.params) || !Array.isArray(c.found_by)) errors.push(`candidates[${i}]: needs id, intent, params, found_by, tickets, runs, state (new, asked, building, dismissed) and dependent`);
  if (!Array.isArray(doc.candidates)) errors.push("candidates: needs a list");
  for (const [i, d] of (Array.isArray(doc.decisions) ? doc.decisions : []).entries()) {
    if (typeof d?.script !== "string" || typeof d.verdict !== "string" || typeof d.at !== "string") errors.push(`decisions[${i}]: needs script, verdict and at`);
    errors.push(...askErrors(`decisions[${i}].ask`, d?.ask ?? null));
  }
  for (const [i, j] of (Array.isArray(doc.jobs) ? doc.jobs : []).entries())
    if (!num(j?.id) || !["build", "fix"].includes(j.kind) || typeof j.name !== "string" || !["repo", "global"].includes(j.scope) || !JOB_STATUS.includes(j.status) || !num(j.tokens_in) || !num(j.tokens_out) || !numOrNull(j.usd) || !num(j.runs)) errors.push(`jobs[${i}]: needs id, kind (build, fix), name, scope, status (queued, running, held, done, failed), tokens_in, tokens_out, usd and runs`);
  if (!Array.isArray(doc.jobs)) errors.push("jobs: needs a list");
  if (!Array.isArray(doc.decisions)) errors.push("decisions: needs a list");
  return errors;
}

// ---- The Scripts page's view logic (mods/factory-scripts draws it; tests/scripts.test.mjs checks it) ----

const MINUS = "−";
export const kb = (n) => (n == null ? "–" : `${n < 0 ? MINUS : ""}${Math.abs(n) >= 1024 ? `${+(Math.abs(n) / 1024).toFixed(1)} MB` : `${+Math.abs(n).toFixed(1)} KB`}`);
export const tokens = (n) => (n == null ? "–" : n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
export const pct = (v) => (v == null ? "–" : `${Math.round(v * 100)}%`);
const signed = (n) => (n > 0 ? "+" : n < 0 ? MINUS : "") + Math.abs(+n.toFixed(1));
export const scriptKey = (s) => `${s.scope}/${s.name}`;
// Where a script's file lives: the repo's .factory/scripts/ or the global one.
export const scriptsWhere = (s) => (s.scope === "global" ? "~/.factory/scripts/" : ".factory/scripts/");

// Header strip: five tiles. tone: good (an improvement), warn, or null.
export function headerTiles(t) {
  const [now, before] = t.calls_per_ticket;
  const delta = now != null && before != null ? +(now - before).toFixed(1) : null;
  return [
    { label: "scripts in use", value: String(t.scripts_in_use), sub: "live and on trial", tone: null },
    { label: "calls saved", value: t.calls_saved.toLocaleString("en-US"), sub: "last 30 days", tone: t.calls_saved > 0 ? "good" : null },
    { label: "output kept out of context", value: kb(t.output_saved_kb), sub: `${t.runs} runs, ${t.misses} made by hand instead`, tone: t.output_saved_kb < 0 ? "warn" : t.output_saved_kb > 0 ? "good" : null },
    { label: "tool calls per ticket", value: delta == null ? "–" : signed(delta), sub: delta == null ? "needs 30 days of calls before and after" : `${before} before, ${now} now`, tone: delta == null || delta === 0 ? null : delta < 0 ? "good" : "warn" },
    { label: "candidates waiting", value: String(t.candidates), sub: "repeated work no script does yet", tone: null },
  ];
}

const side = (o) => (o ? (o.input ?? 0) + (o.output ?? 0) : null);
const TONES = ["accent", "done", "blocked", "working"]; // one per script, biggest first; the rest share "other"
const TOP = TONES.length;
// The one line by the meter: what the learner may build without asking.
const AUTO_WORDS = { off: "nothing, it asks for every script", read: "read-only scripts", all: "any script" };
export function autoCreateLine(mode) {
  return `Auto-create: ${AUTO_WORDS[mode] ?? AUTO_WORDS.read} · change in Config`;
}

// Scripts budget meter: today's spend by script (the top few, then "other") as shares of the limit (of the spend itself with no cap). null: no budget.
export function budgetView(b) {
  if (!b) return null;
  const spent = side(b.spent) ?? 0;
  const limit = side(b.limit); // null: no cap
  const whole = limit || spent || 1;
  const by = [...(b.by_script ?? [])].map((x) => ({ name: x.name, tokens: side(x) ?? 0 })).sort((x, y) => y.tokens - x.tokens || x.name.localeCompare(y.name));
  const top = by.slice(0, TOP).map((x, i) => ({ key: x.name, label: x.name, tone: TONES[i], tokens: x.tokens }));
  const rest = by.slice(TOP).reduce((n, x) => n + x.tokens, 0);
  if (by.length > TOP) top.push({ key: "other", label: "other", tone: "other", tokens: rest });
  const segments = top.map((x) => ({ ...x, share: Math.min(1, x.tokens / whole) }));
  const line = (name, key) => (b.limit?.[key] == null ? `${tokens(b.spent[key])} ${name}` : `${tokens(b.spent[key])} of ${tokens(b.limit[key])} ${name}`);
  return {
    title: limit == null ? `today ${line("in", "input")}, ${line("out", "output")} (no cap)` : `today ${line("in", "input")}, ${line("out", "output")}`,
    segments, spent, limit,
    left: b.left ? `left ${tokens(side(b.left))}` : "no cap",
    resets: `resets ${b.resets_at.slice(11, 16)} UTC`,
    over: limit != null && spent >= limit,
  };
}

const GROUPS = [["live", "Live"], ["trial", "On trial"], ["archived", "Archived"]];
// The library list: Live, On trial, Archived (empty groups dropped), the best saver first within each, then by name.
export function libraryGroups(scripts) {
  return GROUPS.map(([state, title]) => ({
    state, title,
    rows: scripts.filter((s) => s.state === state).sort((a, b) => b.calls_saved - a.calls_saved || a.name.localeCompare(b.name))
      .map((s) => ({ key: scriptKey(s), name: s.name, state, scope: s.scope, sub: `${s.scope === "global" ? "all repos" : "this repo"} · ${s.description ?? ""}`, runs: state === "archived" ? "" : `${s.runs} runs` })),
  })).filter((g) => g.rows.length);
}
// j/k: the library's rows in the order the list shows them.
export const libraryOrder = (scripts) => libraryGroups(scripts).flatMap((g) => g.rows.map((r) => r.key));

// Bars for the 30 days: one column per day, heights as shares of the busiest day.
export function dailyBars(daily) {
  const max = Math.max(1, ...daily.map((d) => d.runs + d.misses));
  return daily.map((d) => ({ day: d.day, runs: d.runs, misses: d.misses, runsShare: d.runs / max, missShare: d.misses / max }));
}

// The requests the buttons send, as the factory-ask dialog's props (lib/actions.js): the person confirms, the CLI files the ask
// to the agent's terminal, a toast says it was sent. None of them edits a script.
const WHY = "Asked from the Scripts page";
const toAgent = (title, detail, confirm, to, text, why, done) => ({ title, detail, confirm, args: ["ask", to, text, "--why", why], done });
export const makeLiveAsk = (s) => toAgent(`Make ${s.name} live?`, "The maintainer runs factory script live; the script's file doesn't change.", "Ask maintainer", "maintainer",
  `Make factory script "${s.name}" live: run factory script live ${s.name}`, WHY, "Asked the maintainer to make it live");
export const archiveAsk = (s) => toAgent(`Archive ${s.name}?`, `The maintainer moves it to ${scriptsWhere(s)}.archive/; restoring it later is one more ask.`, "Ask maintainer", "maintainer",
  `Move factory script "${s.name}" to ${scriptsWhere(s)}.archive/: run factory script archive ${s.name}`, WHY, "Asked the maintainer to archive it");
export const restoreAsk = (s) => toAgent(`Restore ${s.name}?`, `The maintainer moves it back out of ${scriptsWhere(s)}.archive/.`, "Ask maintainer", "maintainer",
  `Move factory script "${s.name}" out of ${scriptsWhere(s)}.archive/: run factory script restore ${s.name}`, WHY, "Asked the maintainer to restore it");
// `e`: what to change is the person's own words, the ask's why.
export const changeAsk = (s) => ({
  title: `Ask the maintainer to change ${s.name}`,
  detail: "Typed into the maintainer's terminal. The page never edits a script.",
  inputs: [{ key: "why", label: "What to change", value: "", hint: "The maintainer reads this as the reason.", required: true }],
  confirm: "Ask maintainer", args: ["ask", "maintainer", `Fix factory script "${s.name}" (${scriptsWhere(s)})`, "--why", "@why"], done: "Asked the maintainer to change it",
});
export const specAsk = (c) => toAgent("Ask the learner for a spec?", c.intent, "Ask learner", "learner",
  `Spec a factory script for: ${c.intent}`, `${c.tickets} tickets, ${c.runs} runs, ${c.out_kb == null ? "unknown" : c.out_kb} KB`, "Asked the learner for a spec");

// Buttons of a script's detail, by state.
export function scriptButtons(s) {
  if (s.state === "archived") return [{ id: "restore", label: "Restore", ask: restoreAsk(s) }];
  return [{ id: "change", label: "Ask maintainer to change", key: "e", ask: changeAsk(s) },
    s.state === "trial" ? { id: "live", label: "Make live now", ask: makeLiveAsk(s) } : null,
    { id: "archive", label: "Archive", ask: archiveAsk(s) }].filter(Boolean);
}

// 1 KB of output is about 250 tokens in the agent's context.
export const TOKENS_PER_KB = 250;
// After about how many runs the script has paid for what the scripter spent on it: its tokens over the tokens one run keeps out of the context.
// null when it has saved nothing yet, or that isn't known (no runs, no sizes, no cost).
export function payBackRuns(s) {
  const spent = s.cost?.total_tokens ?? 0;
  if (!spent || !s.runs || s.output_saved_kb == null || s.output_saved_kb <= 0) return null;
  const perRun = (s.output_saved_kb / s.runs) * TOKENS_PER_KB;
  return perRun > 0 ? Math.max(1, Math.ceil(spent / perRun)) : null;
}
const dollars = (n) => (n == null ? "" : ` ($${n.toFixed(2)})`);
const times = (n) => (n === 1 ? "once" : `${n} times`);
// The Function card: `name(params) -> output`, each param with its meaning. null when the header has neither.
export function functionView(s) {
  if (s.params == null && s.output == null) return null;
  const params = s.params ?? [];
  return { signature: `${s.name}(${params.map((p) => p.name).join(", ")}) -> ${s.output ?? "?"}`, params: params.map((p) => ({ name: p.name, meaning: p.meaning })), none: params.length === 0 };
}
// The Cost card: what the scripter spent writing and fixing the script, and when that pays back.
export function costView(s) {
  const c = s.cost;
  const tok = (x) => x.input + x.output;
  const lines = [];
  if (c.build.runs || tok(c.build)) lines.push(`Built for ${tokens(tok(c.build))} tokens${dollars(c.build.usd)}`);
  if (c.fix.runs || tok(c.fix)) lines.push(`Fixed ${times(c.fix.runs)} for ${tokens(tok(c.fix))} tokens${dollars(c.fix.usd)}`);
  const n = payBackRuns(s);
  const total = c.build.usd == null && c.fix.usd == null ? null : (c.build.usd ?? 0) + (c.fix.usd ?? 0);
  return {
    lines, empty: lines.length ? "" : "No scripter job on record for it.",
    total: lines.length ? `Total ${tokens(c.total_tokens)} tokens${dollars(total)}` : "",
    payback: n == null ? "" : `Pays back after ≈${n} run${n === 1 ? "" : "s"}: ≈${tokens(Math.round((s.output_saved_kb / s.runs) * TOKENS_PER_KB))} tokens kept out of the context per run (1 KB ≈ ${TOKENS_PER_KB} tokens).`,
  };
}

// The Scripter tab: the job queue. Running first, then queued, held, failed, done; newest first within each.
const JOB_ORDER = ["running", "queued", "held", "failed", "done"];
export const runNowAsk = (j) => toAgent(`Run job #${j.id} now?`, `The maintainer runs factory scripter run ${j.id}; budget.scripts still holds it if nothing is left.`, "Ask maintainer", "maintainer",
  `Run the scripter's job #${j.id} (${j.kind} ${j.name}) now: run factory scripter run ${j.id}`, WHY, "Asked the maintainer to run the job");
export const cancelJobAsk = (j) => toAgent(`Cancel job #${j.id}?`, `The maintainer drops the ${j.kind} of ${j.name}: factory scripter cancel ${j.id}.`, "Ask maintainer", "maintainer",
  `Cancel the scripter's job #${j.id} (${j.kind} ${j.name}): run factory scripter cancel ${j.id}`, WHY, "Asked the maintainer to cancel the job");
export const SCRIPTER_NOTE = "The scripter writes and fixes scripts from the learner's specs. Every token it spends is script cost.";
export function jobRows(list, now = Date.now()) {
  const when = (j) => (j.done_at ? `${age(j.done_at, now)} ago` : j.started_at ? `started ${age(j.started_at, now)} ago` : "");
  return [...list].sort((a, b) => JOB_ORDER.indexOf(a.status) - JOB_ORDER.indexOf(b.status) || b.id - a.id).map((j) => {
    const open = j.status === "queued" || j.status === "held";
    return {
      id: j.id, kind: j.kind, name: j.name, status: j.status, tone: j.status === "failed" ? "warn" : j.status === "done" ? "good" : j.status === "held" ? "ask" : null,
      spend: j.tokens_in + j.tokens_out ? `${tokens(j.tokens_in + j.tokens_out)} tokens${dollars(j.usd)}` : "no tokens yet",
      when: when(j),
      line: j.status === "held" ? "budget.scripts has nothing left" : j.status === "failed" ? `failed: ${j.result ?? "no reason recorded"}` : j.status === "done" ? j.result ?? "" : j.why ?? "",
      buttons: open ? [{ id: "run", label: "Run now", ask: runNowAsk(j) }, { id: "cancel", label: "Cancel", ask: cancelJobAsk(j) }] : [],
    };
  });
}

const STATE_LABEL = { trial: "on trial", live: "live", archived: "archived" };
// One script's Overview: replaces -> one call, 30 days, adoption, brief, history; plus its head. `now`: ms.
export function detailView(s, now = Date.now()) {
  const total = s.replaces.reduce((a, r) => a + (r.avg_output_kb ?? 0), 0);
  const known = s.replaces.some((r) => r.avg_output_kb != null);
  const saved = Math.max(0, s.replaces.length - 1);
  return {
    key: scriptKey(s), name: s.name, state: s.state, stateLabel: STATE_LABEL[s.state],
    fn: functionView(s), cost: costView(s),
    effects: s.effects === "write" ? "writes" : "read-only",
    scope: `${s.scope === "global" ? "all repos" : "this repo"}${s.roles.length ? ` · ${s.roles.join(" · ")}` : ""}`,
    description: s.description ?? "", usage: s.usage ?? `factory script ${s.name}`, problems: s.problems ?? [],
    replaces: {
      calls: s.replaces.map((r) => ({ label: r.label, kb: kb(r.avg_output_kb) })),
      one: { name: s.name, kb: kb(s.avg_output_kb) },
      summary: s.replaces.length ? `Each run saves ${saved} call${saved === 1 ? "" : "s"}${known ? ` and about ${kb(total)} → ${kb(s.avg_output_kb)} of output in the agent's context` : ""}.` : "No call shape recorded for it yet.",
      title: `${s.replaces.length} call${s.replaces.length === 1 ? "" : "s"} → 1`,
    },
    stats: [
      { label: "runs", value: String(s.runs), tone: null },
      { label: "calls saved", value: String(s.calls_saved), tone: s.calls_saved > 0 ? "good" : null },
      { label: "output saved", value: kb(s.output_saved_kb), tone: s.output_saved_kb == null ? null : s.output_saved_kb < 0 ? "warn" : "good" },
      { label: "errors", value: s.runs ? pct(s.errors / s.runs) : "–", tone: s.runs && s.errors / s.runs > 0.05 ? "warn" : null },
    ],
    bars: dailyBars(s.daily),
    adoption: { value: s.adoption, text: `Adoption ${pct(s.adoption)} · ${s.misses} session${s.misses === 1 ? "" : "s"} made the calls by hand` },
    brief: s.brief ?? [],
    briefNote: s.brief ? "" : "Archived scripts aren't in any brief.",
    history: [
      ...(s.history.trial_at ? [{ at: s.history.trial_at.slice(0, 10), text: `trial started${s.history.request ? ` · ${s.history.request}` : ""}` }] : []),
      ...s.history.events.map((e) => ({ at: e.at.slice(0, 10), text: `${e.kind}: ${e.text}` })),
      ...s.history.decisions.map((d) => ({ at: d.at.slice(0, 10), text: `learner: ${d.verdict}${d.why ? ` · ${d.why}` : ""}` })),
    ].sort((a, b) => a.at.localeCompare(b.at)),
    source: s.source, sourceNote: s.source_cut > 0 ? `${kb(s.source_cut / 1024)} cut off the end.` : "",
    runsRows: s.recent_runs.map((r) => ({ ticket: r.ticket == null ? "–" : `#${r.ticket}`, agent: r.agent ?? "–", when: `${age(r.at, now)} ago`, time: `${(r.ms / 1000).toFixed(1)} s`, output: kb(r.output_bytes / 1024), result: r.exit === 0 ? "ok" : `exit ${r.exit}`, bad: r.exit !== 0 })),
    buttons: scriptButtons(s),
  };
}

export const CANDIDATES_NOTE = "Repeated work the learner found in several tickets, by more than one strategy, ranked by what a script would save. Each is one function it can write a spec for. Ask for a spec, or dismiss what you don't want: a dismissed one isn't proposed again.";
const CAND_STATE = { new: "new", asked: "asked the learner", building: "maintainer building", dismissed: "dismissed" };
// How a strategy found a candidate: the tag and what it means.
const FOUND_BY = {
  window: ["window", "A run of calls several tickets made the same way"],
  repeat: ["repeat", "The same normalized call, again and again"],
  heavy: ["heavy output", "One call whose output was large and mostly unused"],
  stage: ["stage span", "Everything one stage did first, over and over"],
  learner: ["learner", "The learner proposed it from what it read"],
};
export const foundBy = (k) => ({ key: k, label: FOUND_BY[k]?.[0] ?? k, tip: FOUND_BY[k]?.[1] ?? "" });
// A name for a candidate no script is named for yet: its intent as a slug, the first few words.
export const candidateSlug = (intent) => intent.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean).slice(0, 4).join("-") || "script";
const CAND_ORDER = ["new", "asked", "building", "dismissed"];
const CAND_FILTERS = [["open", "Open"], ["new", "New"], ["asked", "Asked"], ["building", "Building"], ["dismissed", "Dismissed"]];
const inFilter = (c, f) => (f === "open" ? c.state !== "dismissed" : c.state === f);
// The filter chips with their counts.
export const candidateChips = (list) => CAND_FILTERS.map(([key, label]) => ({ key, label, count: list.filter((c) => inFilter(c, key)).length }));
const dismissAsk = (c) => ({ title: "Dismiss this candidate?", detail: `${c.intent}. The learner won't propose it again; Restore brings it back.`, confirm: "Dismiss", args: ["script", "candidate", "dismiss", String(c.id), "Dismissed from the Scripts page"], done: "Candidate dismissed" });
const restoreCandidateAsk = (c) => ({ title: "Restore this candidate?", detail: `${c.intent}. It goes back to the pool as new.`, confirm: "Restore", args: ["script", "candidate", "restore", String(c.id)], done: "Candidate restored" });
// Candidates for a filter (chip key): new, asked, building, dismissed, and the most repeated first within each.
// Dismiss and Restore run the CLI after a confirm; Open learner and Open maintainer ({open: agent}) peek that agent's terminal.
export function candidateRows(list, filter = "open") {
  return list.filter((c) => inFilter(c, filter)).sort((a, b) => CAND_ORDER.indexOf(a.state) - CAND_ORDER.indexOf(b.state) || b.runs - a.runs || a.id - b.id).map((c) => {
    const name = c.name ?? candidateSlug(c.intent);
    const params = (c.params ?? []).map((p) => ({ name: p.name, tip: p.example ? `e.g. ${p.example}` : "" }));
    const button = (id, label, extra) => ({ id, label, ...extra });
    const buttons = c.state === "new" ? [...(c.dependent ? [] : [button("spec", "Ask learner for a spec", { ask: specAsk(c), primary: true })]), button("dismiss", "Dismiss", { ask: dismissAsk(c) })]
      : c.state === "asked" ? [button("learner", "Open learner", { open: "learner" }), button("dismiss", "Dismiss", { ask: dismissAsk(c) })]
      : c.state === "building" ? [button("maintainer", "Open maintainer", { open: "maintainer" })]
      : [button("restore", "Restore", { ask: restoreCandidateAsk(c) })];
    return {
      id: c.id, intent: c.intent, name, guessed: c.name == null, params, output: c.output || "",
      signature: `${name}(${params.map((p) => p.name).join(", ")})${c.output ? ` -> ${c.output}` : ""}`,
      foundBy: (c.found_by ?? []).map(foundBy),
      example: c.example ? { head: `example · #${c.example.ticket}${c.example.role ? ` · ${c.example.role}` : ""}`, commands: c.example.commands } : null,
      state: c.state, stateLabel: CAND_STATE[c.state],
      tickets: `${c.tickets} tickets · ${c.runs} runs`, kept: c.out_kb == null ? "" : `${kb(c.out_kb)} of output kept out of context`,
      note: c.state === "dismissed" ? [c.when?.slice(0, 10), c.why].filter(Boolean).join(" · ") : c.dependent ? "Each call depends on the one before. A script can't replace this run." : c.request?.spec ?? "",
      request: c.request ? `request #${c.request.id}${c.request.name ? ` · ${c.request.name}` : ""}` : "",
      buttons,
    };
  });
}

const VERDICT = { ask: "needs you", keep: "keep", fix: "fix", build: "build", archive: "archive", promote: "make live" };
// The learner's verdicts, newest first. An open Overwatch question gets a link to the Overwatch page.
export function decisionRows(list, now = Date.now()) {
  return [...list].sort((a, b) => b.at.localeCompare(a.at) || b.id - a.id).map((d) => ({
    id: d.id, script: d.script, verdict: VERDICT[d.verdict] ?? d.verdict, tone: d.verdict === "ask" ? "ask" : d.verdict === "archive" || d.verdict === "fix" ? "warn" : "good",
    why: d.why ?? "", when: `${age(d.at, now)} ago`,
    happened: d.ask ? `${d.ask.text}${d.ask.state === "done" ? " (answered)" : ""}` : "",
    overwatch: !!d.ask && d.ask.to === "overwatch" && d.ask.state !== "done",
  }));
}
