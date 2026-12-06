// scripts.json (daemon/scriptspage.ts writes it): the Scripts page's one data source.
const num = (v) => typeof v === "number" && Number.isFinite(v);
const numOrNull = (v) => v === null || num(v);
const STATES = ["trial", "live", "archived"];
const ASK_STATES = ["open", "delivered", "done"];
const askErrors = (at, a) => (a === null ? [] : !a || !num(a.id) || typeof a.text !== "string" || !ASK_STATES.includes(a.state) ? [`${at}: needs {id, to, text, state} or null`] : []);

export function validateScriptsPage(doc) {
  if (!doc || typeof doc !== "object" || typeof doc.at !== "string") return ["needs {at, totals, budget, scripts, candidates, decisions}"];
  const errors = [];
  const t = doc.totals;
  for (const k of ["scripts_in_use", "calls_saved", "output_saved_kb", "runs", "misses", "candidates"]) if (!num(t?.[k])) errors.push(`totals.${k}: needs a number`);
  if (!Array.isArray(t?.calls_per_ticket) || t.calls_per_ticket.length !== 2 || !t.calls_per_ticket.every(numOrNull)) errors.push("totals.calls_per_ticket: needs [now, before], each a number or null");
  const b = doc.budget;
  if (b !== null && (!b || typeof b !== "object" || typeof b.resets_at !== "string" || !b.spent || !b.split)) errors.push("budget: needs the learning budget {limit, spent, left, split, resets_at}, or null");
  for (const [i, s] of (Array.isArray(doc.scripts) ? doc.scripts : []).entries()) {
    const at = `scripts[${i}]`;
    if (typeof s?.name !== "string" || !["repo", "global"].includes(s.scope) || !STATES.includes(s.state)) { errors.push(`${at}: needs name, scope and state`); continue; }
    for (const k of ["runs", "errors", "calls_saved", "misses"]) if (!num(s[k])) errors.push(`${at}.${k}: needs a number`);
    for (const k of ["avg_output_kb", "output_saved_kb", "adoption"]) if (!numOrNull(s[k])) errors.push(`${at}.${k}: a number, or null`);
    if (!Array.isArray(s.daily) || !s.daily.every((d) => typeof d?.day === "string" && num(d.runs) && num(d.misses))) errors.push(`${at}.daily: needs {day, runs, misses} each`);
    if (!Array.isArray(s.replaces) || !s.replaces.every((r) => typeof r?.label === "string" && numOrNull(r.avg_output_kb))) errors.push(`${at}.replaces: needs {label, avg_output_kb} each`);
    if (s.brief !== null && (!Array.isArray(s.brief) || s.brief.length !== 3)) errors.push(`${at}.brief: three lines, or null when archived`);
    if (typeof s.source !== "string" || !Array.isArray(s.recent_runs) || !Array.isArray(s.history?.decisions) || !Array.isArray(s.history?.events)) errors.push(`${at}: needs source, recent_runs and history {decisions, events}`);
    for (const d of s.history?.decisions ?? []) errors.push(...askErrors(`${at}.history.decisions.ask`, d.ask ?? null));
  }
  if (!Array.isArray(doc.scripts)) errors.push("scripts: needs a list");
  for (const [i, c] of (Array.isArray(doc.candidates) ? doc.candidates : []).entries())
    if (!Array.isArray(c?.run) || !num(c.tickets) || !num(c.times) || !["new", "asked", "building"].includes(c.state) || typeof c.dependent !== "boolean") errors.push(`candidates[${i}]: needs run, tickets, times, state (new, asked, building) and dependent`);
  if (!Array.isArray(doc.candidates)) errors.push("candidates: needs a list");
  for (const [i, d] of (Array.isArray(doc.decisions) ? doc.decisions : []).entries()) {
    if (typeof d?.script !== "string" || typeof d.verdict !== "string" || typeof d.at !== "string") errors.push(`decisions[${i}]: needs script, verdict and at`);
    errors.push(...askErrors(`decisions[${i}].ask`, d?.ask ?? null));
  }
  if (!Array.isArray(doc.decisions)) errors.push("decisions: needs a list");
  return errors;
}
