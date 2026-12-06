// blueprints.json, the Blueprint page's data (daemon/blueprints.ts writes it), and
// the order the page draws a blueprint's stages in. Pure, so node tests it.

export function validateBlueprints(doc) {
  const errors = [];
  if (!doc || !Number.isInteger(doc.days) || !Array.isArray(doc.blueprints)) return ["needs {days, blueprints: []}"];
  doc.blueprints.forEach((b, i) => {
    const p = `blueprints[${i}]`;
    if (typeof b.name !== "string") errors.push(`${p}.name: needs text`);
    if (b.error != null && typeof b.error !== "string") errors.push(`${p}.error: needs text or null`);
    if (!Array.isArray(b.stages)) return errors.push(`${p}.stages: needs an array`);
    // The V2 page's numbers (lib/blueprint-v2.js), absent from an older daemon's file.
    if (b.stats != null && !Number.isInteger(b.stats.tickets)) errors.push(`${p}.stats: needs {tickets, clean, ask_to_pr_min, usd}`);
    b.stages.forEach((s, j) => {
      if (typeof s.id !== "string" || !Number.isInteger(s.runs) || !Array.isArray(s.next)) errors.push(`${p}.stages[${j}]: needs {id, runs, next}`);
      if (s.step != null && typeof s.step !== "string") errors.push(`${p}.stages[${j}].step: needs text or null`);
      if (s.label != null && typeof s.label !== "string") errors.push(`${p}.stages[${j}].label: needs text or null`);
      if (s.irreversible != null && typeof s.irreversible !== "boolean") errors.push(`${p}.stages[${j}].irreversible: needs true or false`);
      if (s.last != null && (!Array.isArray(s.last) || !Array.isArray(s.recent))) errors.push(`${p}.stages[${j}]: needs last and recent as lists`);
    });
  });
  if (doc.steps != null && (typeof doc.steps !== "object" || Array.isArray(doc.steps))) errors.push("steps: needs {name: {file, label, description, output}}");
  (doc.drafts ?? []).forEach((d, i) => {
    if (typeof d.name !== "string" || !Number.isInteger(d.ticket) || !Array.isArray(d.stages)) errors.push(`drafts[${i}]: needs {name, ticket, stages}`);
  });
  return errors;
}

// The path with no surprises first (start, then each stage's first next), then any
// stage it skips. A parallel group's branches come right after it, each with `branchOf`.
// Each stage gets what its box says under the name.
export function stageOrder(b) {
  const by = Object.fromEntries(b.stages.map((s) => [s.id, s]));
  const branchOf = Object.fromEntries(b.stages.flatMap((s) => (s.parallel ?? []).filter((n) => by[n]).map((n) => [n, s.id])));
  const path = [];
  for (let at = b.start; at && by[at] && !path.includes(at); at = by[at].next[0]) path.push(at);
  const rest = b.stages.map((s) => s.id).filter((id) => !path.includes(id) && !branchOf[id]);
  const who = (s) => s.parallel ? `${s.parallel.length} in parallel` : s.agent ? `${s.agent} agent` : s.check ? `check: ${s.check}` : s.gate === "human" ? "you" : "daemon";
  return [...path, ...rest].flatMap((id) => [id, ...(by[id].parallel ?? []).filter((n) => branchOf[n] === id)])
    .map((id) => ({ ...by[id], onPath: path.includes(branchOf[id] ?? id), branchOf: branchOf[id] ?? null, who: who(by[id]) }));
}

// One line per thing the boxes can't show: skips, failure routes, gates, rules.
export function stageNotes(b) {
  const notes = [];
  for (const s of b.stages) {
    if (s.parallel?.length) notes.push(`${s.id} runs ${s.parallel.join(", ")} at once; it goes on once every one passes.`);
    if (s.next.length > 1) notes.push(`${s.id} can go to ${s.next.join(" or ")}; the ${b.orchestrator ?? "orchestrator"} agent picks.`);
    if (s.on_fail) notes.push(`${s.id} fails back to ${s.on_fail}.`);
    if (s.requires === "ready") notes.push(`${s.id} waits for the ready rules.`);
    if (s.gate === "human") notes.push(`${s.id} waits for you.`);
    if (s.role === "verify" || s.role === "review") notes.push(`${s.id} must end with a ${s.role === "verify" ? "holdout" : "review"} verdict.`);
  }
  return notes;
}

const SAME = ["step", "agent", "check", "on_fail", "gate", "requires"];
const differs = (a, b) => SAME.some((k) => (a[k] ?? null) !== (b[k] ?? null)) || (a.next ?? []).join() !== (b.next ?? []).join() || (a.parallel ?? []).join() !== (b.parallel ?? []).join();

// A pending maintainer request's draft of a blueprint, set against the current one: each
// draft stage marked added, changed or same, in the draft's path order, and the stages
// the draft drops. `current` is null for a blueprint the request creates.
export function draftView(current, draft) {
  const old = Object.fromEntries((current?.stages ?? []).map((s) => [s.id, s]));
  const have = new Set(draft.stages.map((s) => s.id));
  const marked = { ...draft, stages: draft.stages.map((s) => ({ ...s, change: !current || !old[s.id] ? "added" : differs(old[s.id], s) ? "changed" : "same" })) };
  const stages = draft.error ? [] : stageOrder(marked);
  const removed = (current?.stages ?? []).filter((s) => !have.has(s.id));
  const count = (c) => stages.filter((s) => s.change === c).length;
  const parts = [[count("added"), "added"], [removed.length, "removed"], [count("changed"), "changed"]].filter(([n]) => n > 0).map(([n, w]) => `${n} ${w}`);
  return { name: draft.name, ticket: draft.ticket, title: draft.title ?? "", isNew: !current, error: draft.error ?? null, stages, removed,
    summary: current ? parts.join(", ") || "no stage changes (only text differs)" : "a new blueprint" };
}

// Each pending draft with the current blueprint it replaces, for the page.
export function draftsFor(doc, name) {
  return (doc?.drafts ?? []).filter((d) => d.name === name).map((d) => draftView((doc.blueprints ?? []).find((b) => b.name === name) ?? null, d));
}

// The end step: the last stage on the path that waits for you (gate: human), else the last
// stage on the path. Branches of a group never end a ticket. Null for a blueprint with no stages.
export function endStep(b) {
  const path = stageOrder(b).filter((s) => s.onPath && !s.branchOf);
  return path.findLast((s) => s.gate === "human") ?? path.at(-1) ?? null;
}

// Does the blueprint open a PR? A stage (or the shared step it names) called "pr".
export const hasPrStep = (b) => (b?.stages ?? []).some((s) => s.id === "pr" || s.step === "pr");

// What the page draws for a blueprint's stages, top to bottom: a plain stage is { id, name, branches: null };
// a parallel group is { id, name, branches: [{ id, name, ... }] } drawn as a bracket with a lane per branch.
// `name` is the stage's own id (a blueprint you wrote names its own); `label` its optional button text.
export function laneRows(b) {
  const by = Object.fromEntries((b?.stages ?? []).map((s) => [s.id, s]));
  const item = (s) => ({ id: s.id, name: s.id, label: s.label ?? null, irreversible: s.irreversible === true, gate: s.gate ?? "auto", who: s.agent ? `${s.agent} agent` : s.check ? `check: ${s.check}` : null });
  return stageOrder(b).filter((s) => !s.branchOf).map((s) => ({ ...item(s), branches: s.parallel?.length ? s.parallel.filter((n) => by[n]).map((n) => item(by[n])) : null }));
}

// Each row's state against the ticket's stage: done (before it), now, next. A group is now while
// the ticket is at the group or any of its branches; a branch is now when the ticket is at it
// (`running`: the branch ids that run now, from the ticket's sessions, when known), else it
// follows its group.
export function laneStates(rows, at, running = []) {
  const here = (r) => r.id === at || (r.branches ?? []).some((x) => x.id === at);
  const i = rows.findIndex(here);
  return rows.map((r, j) => {
    const state = i < 0 ? "next" : j < i ? "done" : j === i ? "now" : "next";
    const branches = r.branches?.map((x) => ({ ...x, state: state === "now" ? (x.id === at || running.includes(x.id) ? "now" : at === r.id ? "now" : "done") : state }));
    return { ...r, state, branches };
  });
}
