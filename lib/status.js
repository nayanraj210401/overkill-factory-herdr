// The contract between the daemon and the window: the shape of status.json.
// In M1 the fixtures follow it; in M2 the daemon writes it. Pure, no Herdr imports,
// so the mods and `node --test` share it.

export const STATES = ["grooming", "queued", "running", "paused", "blocked", "parked", "ready", "merged", "closed"];
const NEEDS = ["attention", "question", "merge", "parked"];
const WHERE = ["local", "cloud"];
const SETUP = ["ok", "missing", "skipped"];
export const PR_STATES = ["open", "draft", "merged", "closed"];

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const isStr = (v) => typeof v === "string" && v.length > 0;
const isTime = (v) => isStr(v) && !Number.isNaN(Date.parse(v));

function tokens(v, path, errors) {
  if (!isObj(v) || !isNum(v.input) || !isNum(v.output)) errors.push(`${path}: needs {input, output} numbers`);
}

const CI = ["pass", "fail", "running", "none"];
function pr(v, path, errors) {
  if (v == null) return;
  if (!isObj(v) || !Number.isInteger(v.number) || typeof v.watched !== "boolean") errors.push(`${path}: needs {number, watched}`);
  else if (v.checked_at != null && !isTime(v.checked_at)) errors.push(`${path}.checked_at: needs an ISO time`);
  // url and state are optional so an older status.json still reads; the daemon always writes both.
  // ci is the PR's checks (watch.ts ciOf): pass | fail | running | none, with the failing checks' names.
  if (isObj(v) && v.ci != null && !CI.includes(v.ci)) errors.push(`${path}.ci: needs one of ${CI.join(", ")}`);
  if (isObj(v) && v.ci_fail != null && !isStr(v.ci_fail)) errors.push(`${path}.ci_fail: needs text or null`);
  if (isObj(v) && v.url != null && !/^https?:\/\//.test(v.url)) errors.push(`${path}.url: needs the PR's web address`);
  if (isObj(v) && v.state != null && !PR_STATES.includes(v.state)) errors.push(`${path}.state: "${v.state}" is not one of ${PR_STATES.join(", ")}`);
}

const ROLLUPS = ["none", "open", "ready", "blocked", "partial", "merged"];
// Optional: every PR of the ticket in merge order, and their rollup (lib/prs.js rollupPrs).
function prs(t, path, errors) {
  if (t.prs == null && t.pr_rollup == null) return;
  if (!Array.isArray(t.prs)) return errors.push(`${path}.prs: needs an array`);
  t.prs.forEach((v, i) => {
    pr(v, `${path}.prs[${i}]`, errors);
    if (!isObj(v) || !isStr(v.repo) || typeof v.ready !== "boolean") errors.push(`${path}.prs[${i}]: needs {repo, ready: boolean, number, watched}`);
    else if (v.review != null && !isStr(v.review)) errors.push(`${path}.prs[${i}].review: needs text or null`);
  });
  const r = t.pr_rollup;
  if (!isObj(r) || !ROLLUPS.includes(r.state) || !Number.isInteger(r.merged) || !Number.isInteger(r.total) || !isStr(r.text))
    errors.push(`${path}.pr_rollup: needs {state: ${ROLLUPS.join("|")}, merged, total, text}`);
}

// Optional: the repos a ticket works in, its lead first (multi-repo; one factory per lead repo).
function repos(v, path, errors) {
  if (v == null) return;
  if (!Array.isArray(v) || !v.length) return errors.push(`${path}: needs a non-empty array`);
  v.forEach((r, i) => {
    if (!isObj(r) || !isStr(r.slug) || typeof r.lead !== "boolean") errors.push(`${path}[${i}]: needs {slug, lead: boolean, pr, worktree}`);
    else {
      pr(r.pr, `${path}[${i}].pr`, errors);
      if (r.worktree != null && !isStr(r.worktree)) errors.push(`${path}[${i}].worktree: needs a path or null`);
      if (r.branch != null && !isStr(r.branch)) errors.push(`${path}[${i}].branch: needs text or null`);
      if (r.merged_at != null && !isTime(r.merged_at)) errors.push(`${path}[${i}].merged_at: needs an ISO time or null`);
      if (r.merge != null && !(Number.isInteger(r.merge) && r.merge >= 1)) errors.push(`${path}[${i}].merge: needs its place in the merge order (1, 2…)`);
    }
  });
  if (v.filter((r) => r?.lead).length !== 1) errors.push(`${path}: needs exactly one lead repo`);
}

export const ROUND_VERDICTS = ["fix", "pushback", "escalate"];
export const ROUND_STATES = ["judging", "fixing", "fixed", "replying", "replied", "needs-you"];
const DECIDERS = ["you", "pre-judge", "babysitter"];
// Optional: the ticket's current review round (daemon/babysit.ts): its comments with verdict, who decided and
// where each stands, the open round's token cost against review.round_budget, and the away rule's agreement score.
function round(v, path, errors) {
  if (v == null) return;
  if (!isObj(v) || !Number.isInteger(v.n) || v.n < 1 || !isTime(v.started_at) || (v.closed_at != null && !isTime(v.closed_at)) || !Array.isArray(v.comments))
    return errors.push(`${path}: needs {n, started_at, closed_at, comments: []}`);
  v.comments.forEach((c, i) => {
    const p = `${path}.comments[${i}]`;
    if (!isObj(c) || !Number.isInteger(c.id) || !isStr(c.author) || typeof c.body !== "string") errors.push(`${p}: needs {id, author, body}`);
    else {
      if (c.path != null && !isStr(c.path)) errors.push(`${p}.path: needs text`);
      if (c.line != null && !Number.isInteger(c.line)) errors.push(`${p}.line: needs an integer`);
      if (c.verdict != null && !ROUND_VERDICTS.includes(c.verdict)) errors.push(`${p}.verdict: needs one of ${ROUND_VERDICTS.join(", ")} or null`);
      if (c.suggested != null && !ROUND_VERDICTS.includes(c.suggested)) errors.push(`${p}.suggested: needs one of ${ROUND_VERDICTS.join(", ")}`);
      if (c.decided_by != null && !DECIDERS.includes(c.decided_by)) errors.push(`${p}.decided_by: needs one of ${DECIDERS.join(", ")}`);
      if (!ROUND_STATES.includes(c.state)) errors.push(`${p}.state: needs one of ${ROUND_STATES.join(", ")}`);
      if (c.sha != null && !isStr(c.sha)) errors.push(`${p}.sha: needs text`);
    }
  });
  if (v.cost != null) tokens(v.cost, `${path}.cost`, errors);
  if (v.budget != null && (!isObj(v.budget) || [v.budget.input, v.budget.output].some((x) => x != null && !isNum(x)))) errors.push(`${path}.budget: needs {input, output} numbers or null`);
  if (!Number.isInteger(v.away_pushbacks) || v.away_pushbacks < 0) errors.push(`${path}.away_pushbacks: needs a count`);
  const a = v.agreement;
  if (a != null && (!isObj(a) || !(a.rate == null || isNum(a.rate)) || !isNum(a.min) || typeof a.ok !== "boolean" || !Number.isInteger(a.examples))) errors.push(`${path}.agreement: needs {rate, examples, min, ok}`);
}

function ticket(t, i, errors) {
  const p = `tickets[${i}]`;
  if (!isObj(t)) return errors.push(`${p}: not an object`);
  if (!Number.isInteger(t.id)) errors.push(`${p}.id: needs an integer`);
  if (!isStr(t.title)) errors.push(`${p}.title: needs text`);
  if (!STATES.includes(t.state)) errors.push(`${p}.state: "${t.state}" is not one of ${STATES.join(", ")}`);
  if (!isStr(t.blueprint)) errors.push(`${p}.blueprint: needs text`);
  if (t.stage != null && !isStr(t.stage)) errors.push(`${p}.stage: needs text or null`);
  if (t.detail != null && typeof t.detail !== "string") errors.push(`${p}.detail: needs text or null`);
  if (!isTime(t.updated_at)) errors.push(`${p}.updated_at: needs an ISO time`);
  tokens(t.tokens, `${p}.tokens`, errors);
  tokens(t.budget, `${p}.budget`, errors);
  if (t.warning != null && !isStr(t.warning)) errors.push(`${p}.warning: needs text or null`);
  if (!isNum(t.usd)) errors.push(`${p}.usd: needs a number`);
  if (!WHERE.includes(t.where)) errors.push(`${p}.where: needs "local" or "cloud"`);
  pr(t.pr, `${p}.pr`, errors);
  repos(t.repos, `${p}.repos`, errors);
  round(t.round, `${p}.round`, errors);
  prs(t, p, errors);
  if (t.needs != null && (!isObj(t.needs) || !NEEDS.includes(t.needs.kind) || !isStr(t.needs.text)))
    errors.push(`${p}.needs: needs {kind: ${NEEDS.join("|")}, text}`);
  // Optional: a grooming or parked ticket's open questions, numbered as its `A1:` answers are.
  if (t.questions != null) {
    if (!Array.isArray(t.questions)) errors.push(`${p}.questions: needs an array`);
    else t.questions.forEach((q, j) => {
      if (!isObj(q) || !Number.isInteger(q.n) || !["product", "engineering"].includes(q.kind) || !isStr(q.text))
        errors.push(`${p}.questions[${j}]: needs {n, kind: product|engineering, text}`);
    });
  }
  // Optional: the PRs linked to the ticket (daemon/links.ts), one per target.
  if (t.links != null) {
    if (!Array.isArray(t.links)) errors.push(`${p}.links: needs an array`);
    else t.links.forEach((l, j) => {
      if (!isObj(l) || !isStr(l.kind) || !isStr(l.target) || !isStr(l.by) || !isTime(l.at)) errors.push(`${p}.links[${j}]: needs {kind, target, by, at}`);
    });
  }
  // Optional: the ticket's files an agent shared on claude.ai, one link per file.
  if (t.artifacts != null) {
    if (!Array.isArray(t.artifacts)) errors.push(`${p}.artifacts: needs an array`);
    else t.artifacts.forEach((a, j) => {
      if (!isObj(a) || !isStr(a.file) || !/^https:\/\/claude\.ai\/\S+$/.test(a.url ?? "") || !["artifact", "doc"].includes(a.kind) || !isTime(a.at))
        errors.push(`${p}.artifacts[${j}]: needs {file, url: https://claude.ai/…, kind: artifact|doc, at}`);
    });
    if (Array.isArray(t.artifacts) && new Set(t.artifacts.map((a) => a?.file)).size !== t.artifacts.length) errors.push(`${p}.artifacts: one link per file`);
  }
  // Optional: the ticket's newest journal events (daemon/journal.ts), oldest first, for the Ticket page's Activity.
  if (t.events != null) {
    if (!Array.isArray(t.events)) errors.push(`${p}.events: needs an array`);
    else t.events.forEach((e, j) => {
      if (!isObj(e) || !isStr(e.kind) || !isStr(e.text) || !isTime(e.at)) errors.push(`${p}.events[${j}]: needs {kind, text, at}`);
    });
  }
  // Optional: a running ticket the plan limit stopped, and when its next session starts.
  if (t.resume_at != null && (!isTime(t.resume_at) || t.state !== "running")) errors.push(`${p}.resume_at: needs an ISO time, on a running ticket`);
  if (t.blocked_by != null && !Number.isInteger(t.blocked_by)) errors.push(`${p}.blocked_by: needs an integer or null`);
  if (t.terminal != null && !isStr(t.terminal)) errors.push(`${p}.terminal: needs a herdr-core address (t7) or null`);
  if (t.session != null && !(Number.isInteger(t.session) && t.session >= 1)) errors.push(`${p}.session: needs the session number (1, 2…) or null`);
  // Optional, for the sidebar's Working row: when the current stage began, its live agent, the slice it builds.
  if (t.stage_started_at != null && !isTime(t.stage_started_at)) errors.push(`${p}.stage_started_at: needs an ISO time`);
  if (t.agent != null && !isStr(t.agent)) errors.push(`${p}.agent: needs the agent's name`);
  if (t.transcript != null && !isStr(t.transcript)) errors.push(`${p}.transcript: needs the live session's transcript path`);
  if (t.slice != null && !(isObj(t.slice) && Number.isInteger(t.slice.n) && Number.isInteger(t.slice.of) && t.slice.n >= 1 && t.slice.n <= t.slice.of))
    errors.push(`${p}.slice: needs {n, of}, the slice in hand and how many`);
  // Optional: the owner's note (the New ticket dialog's second box), and the stage bar's counts.
  if (t.notes != null && !isStr(t.notes)) errors.push(`${p}.notes: needs text or null`);
  if (t.progress != null) {
    const q = t.progress;
    if (!isObj(q) || !Number.isInteger(q.done) || q.done < 0 || !Number.isInteger(q.total) || q.total < 1 || (t.stage != null && q.now !== t.stage))
      errors.push(`${p}.progress: needs {done, total, now} counts with now the current stage`);
  }
  if (t.state === "blocked" && t.blocked_by == null) errors.push(`${p}: state blocked needs blocked_by`);
  if (t.state === "parked" && t.needs?.kind !== "parked") errors.push(`${p}: state parked needs needs.kind "parked"`);
}

// One line per problem, so a mod can show them as-is. [] means valid.
export function validateStatus(s) {
  const errors = [];
  if (!isObj(s)) return ["status.json: not a JSON object"];
  if (s.version !== 1) errors.push(`version: expected 1, got ${JSON.stringify(s.version)}`);
  if (!isTime(s.generated_at)) errors.push("generated_at: needs an ISO time");
  if (!["fixture", "daemon"].includes(s.source)) errors.push(`source: needs "fixture" or "daemon"`);
  if (!isObj(s.factory) || !isStr(s.factory.name) || !isStr(s.factory.repo) || typeof s.factory.daemon !== "boolean")
    errors.push("factory: needs {name, repo, daemon: boolean}");
  else if (s.factory.repos != null && (!Array.isArray(s.factory.repos) || !s.factory.repos.every(isStr) || s.factory.repos[0] !== s.factory.repo))
    errors.push("factory.repos: needs the repo slugs, the lead (factory.repo) first");
  else if (s.factory.path != null && !isStr(s.factory.path)) errors.push("factory.path: needs the lead repo's checkout folder");
  // Optional: the daemon's own build (its checkout's commit and date), and the schema version
  // (the migration count), for the About popup.
  else if (s.factory.build != null && (!isObj(s.factory.build) || !isStr(s.factory.build.commit) || !isTime(s.factory.build.date)))
    errors.push("factory.build: needs {commit, date: ISO time} or nothing");
  else if (s.factory.schema != null && !(Number.isInteger(s.factory.schema) && s.factory.schema >= 1))
    errors.push("factory.schema: needs the migration count as an integer");
  if (!isObj(s.plan) || !isNum(s.plan.window_5h) || !isNum(s.plan.week)) errors.push("plan: needs {window_5h, week} fractions");
  else if (s.plan.hold != null && !isStr(s.plan.hold)) errors.push("plan.hold: needs text or null");
  // plan.source: "claude" (Claude Code's own reading, as of plan.as_of), "estimate"
  // (this factory's tokens against limits set by hand) or "none" (nothing to go on).
  else if (s.plan.source != null && !["claude", "estimate", "none"].includes(s.plan.source)) errors.push("plan.source: needs claude, estimate or none");
  else if (s.plan.as_of != null && !isTime(s.plan.as_of)) errors.push("plan.as_of: needs an ISO time or null");
  const d = s.today;
  if (!isObj(d)) errors.push("today: missing");
  else {
    for (const k of ["time_to_pr_min", "cost_per_pr_usd", "interactions_per_pr", "revert_rate", "usd"])
      if (!isNum(d[k])) errors.push(`today.${k}: needs a number`);
    tokens(d.tokens, "today.tokens", errors);
    tokens(d.budget, "today.budget", errors);
  }
  // Optional: away mode, and what happened while you were away (the Home digest).
  if (s.away != null) {
    const a = s.away;
    if (!isObj(a) || typeof a.on !== "boolean" || !isTime(a.since) || (a.until != null && !isTime(a.until)) || !Array.isArray(a.events))
      errors.push("away: needs {on, since, until, events: []}");
    else a.events.forEach((e, i) => { if (!isStr(e?.who) || !isStr(e?.what) || !isTime(e?.at)) errors.push(`away.events[${i}]: needs {ticket, who, what, at}`); });
  }
  // Optional: the UI gates (V2_UI in factory.yaml or config.yaml); none means every gate is off.
  // Optional: the UI gates (V2_UI, V2_SIDEBAR); none means every gate is off.
  if (s.ui != null && (!isObj(s.ui) || typeof s.ui.v2 !== "boolean" || (s.ui.sidebar != null && typeof s.ui.sidebar !== "boolean")))
    errors.push("ui: needs {v2: boolean, sidebar?: boolean}");
  // Optional: blueprints whose ready PRs merge themselves, with their revert rate (Home shows it).
  if (s.auto_gates != null) {
    if (!Array.isArray(s.auto_gates)) errors.push("auto_gates: needs a list");
    else s.auto_gates.forEach((g, i) => { if (!isObj(g) || !isStr(g.blueprint) || !isNum(g.merged) || !isNum(g.reverted) || !isNum(g.revert_rate)) errors.push(`auto_gates[${i}]: needs {blueprint, merged, reverted, revert_rate}`); });
  }
  // Optional: each repo's last scheduled full-suite run (repo health), for Home. ok: true passed,
  // false a command failed (command, failure: its first failure), null it couldn't run (error says why).
  if (s.health != null) {
    if (!Array.isArray(s.health)) errors.push("health: needs a list");
    else s.health.forEach((h, i) => {
      if (!isObj(h) || !isStr(h.repo) || ![true, false, null].includes(h.ok) || !isTime(h.at) || (h.ticket != null && !Number.isInteger(h.ticket))
        || (h.ok === false && (!isStr(h.command) || !isStr(h.failure))) || (h.ok === null && !isStr(h.error)))
        errors.push(`health[${i}]: needs {repo, ok: true|false|null, at, branch, commit, command and failure when false, error when null, ticket}`);
    });
  }
  // Optional: Factory health (problems.ts): each distinct agent problem once, with a count.
  if (s.factory_health != null) {
    if (!Array.isArray(s.factory_health)) errors.push("factory_health: needs a list");
    else s.factory_health.forEach((h, i) => {
      if (!isObj(h) || !isStr(h.kind) || !isStr(h.agent) || !isStr(h.item) || !isNum(h.count) || !isTime(h.last_seen) || !Array.isArray(h.tickets) || typeof h.needs_person !== "boolean")
        errors.push(`factory_health[${i}]: needs {kind, agent, item, detail, count, first_seen, last_seen, tickets, routed_to, needs_person}`);
    });
  }
  // Optional: the first-run checklist, present while the lead repo has no .factory/.
  if (s.setup != null) {
    if (!isObj(s.setup) || !Array.isArray(s.setup.steps) || !s.setup.steps.length) errors.push("setup: needs {steps: [{id, label, status, fix}]}");
    else s.setup.steps.forEach((st, i) => {
      if (!isObj(st) || !isStr(st.id) || !isStr(st.label) || !SETUP.includes(st.status) || (st.fix != null && !isStr(st.fix)))
        errors.push(`setup.steps[${i}]: needs {id, label, status: ${SETUP.join("|")}, fix: text or null}`);
    });
  }
  // Optional: repos whose git tracks .factory/, which should stay local; Home warns with the fix to run.
  if (s.tracked_factory != null) {
    if (!Array.isArray(s.tracked_factory)) errors.push("tracked_factory: needs a list");
    else s.tracked_factory.forEach((x, i) => { if (!isObj(x) || !isStr(x.repo) || !isNum(x.files) || !isStr(x.fix)) errors.push(`tracked_factory[${i}]: needs {repo, files, fix}`); });
  }
  // Optional: which claude the sessions run, and the others found, for the Config page.
  if (s.claude != null && (!Array.isArray(s.claude.found) || s.claude.found.some((f) => typeof f?.path !== "string")))
    errors.push("claude: needs {path, version, why, found: [{path, version}]}");
  // Optional: tuned settings (learn overrides) beside the files' values, for the Config page.
  if (s.overrides != null) {
    const scalar = (v) => ["string", "number", "boolean"].includes(typeof v);
    if (!Array.isArray(s.overrides)) errors.push("overrides: needs an array");
    else s.overrides.forEach((o, i) => {
      if (!isStr(o?.key) || !scalar(o?.value) || !(o.file == null || scalar(o.file)) || !(o.reason == null || typeof o.reason === "string") || !isTime(o?.at))
        errors.push(`overrides[${i}]: needs {key, value, file, reason, at}`);
    });
  }
  // Optional: open notes one agent left another (factory ask), for Needs you and Config's Pending changes.
  if (s.asks != null) {
    if (!Array.isArray(s.asks)) errors.push("asks: needs an array");
    else s.asks.forEach((a, i) => {
      if (!isObj(a) || !Number.isInteger(a.id) || !isStr(a.from) || !isStr(a.to) || !isStr(a.text) || !isTime(a.at) || (a.ticket != null && !Number.isInteger(a.ticket)) || typeof a.delivered !== "boolean")
        errors.push(`asks[${i}]: needs {id, from, to, text, why, ticket, at, delivered}`);
    });
  }
  errors.push(...validatePrs(s));
  if (!Number.isInteger(s.to_review)) errors.push("to_review: needs an integer");
  if (!Number.isInteger(s.rules_failing)) errors.push("rules_failing: needs an integer");
  if (!Array.isArray(s.tickets)) errors.push("tickets: needs an array");
  else {
    s.tickets.forEach((t, i) => ticket(t, i, errors));
    const ids = s.tickets.map((t) => t?.id);
    const dup = ids.find((id, i) => ids.indexOf(id) !== i);
    if (dup !== undefined) errors.push(`tickets: id ${dup} appears twice`);
  }
  return errors;
}

// Optional top-level `prs` and `issues` (daemon/prsync.ts, lib/prs.js): your PRs (yours or the factory's) and
// the issues assigned to you, each repo's open ones, newest first. A PR carries its checks (ci pass|fail|running|none,
// ci_fail), review (approved|changes_requested|review_required|null), labels, additions/deletions/files,
// closes (issue numbers its body closes), and the factory link: ticket, worktree, ready ("failing" or null).
const REVIEW = ["approved", "changes_requested", "review_required"];
export function validatePrs(s) {
  const errors = [];
  const list = (key, each) => {
    if (s[key] == null) return;
    if (!Array.isArray(s[key])) return errors.push(`${key}: needs an array`);
    s[key].forEach((x, i) => each(x, `${key}[${i}]`));
    const ids = s[key].map((x) => `${x?.repo}#${x?.number}`);
    const dup = ids.find((id, i) => ids.indexOf(id) !== i);
    if (dup) errors.push(`${key}: ${dup} appears twice`);
  };
  const common = (x, p) => {
    if (!isObj(x) || !isStr(x.repo) || !Number.isInteger(x.number) || !isStr(x.title) || !/^https?:\/\//.test(x.url ?? "")) return errors.push(`${p}: needs {repo, number, title, url}`), false;
    if (!Array.isArray(x.labels) || !x.labels.every(isStr)) errors.push(`${p}.labels: needs a list of names`);
    if (x.ticket != null && !Number.isInteger(x.ticket)) errors.push(`${p}.ticket: needs a ticket id or null`);
    return true;
  };
  list("prs", (x, p) => {
    if (!common(x, p)) return;
    if (typeof x.draft !== "boolean") errors.push(`${p}.draft: needs a boolean`);
    if (!CI.includes(x.ci)) errors.push(`${p}.ci: needs one of ${CI.join(", ")}`);
    if (x.review != null && !REVIEW.includes(x.review)) errors.push(`${p}.review: needs one of ${REVIEW.join(", ")} or null`);
    for (const k of ["additions", "deletions", "files"]) if (!isNum(x[k])) errors.push(`${p}.${k}: needs a number`);
    if (!Array.isArray(x.closes) || !x.closes.every(Number.isInteger)) errors.push(`${p}.closes: needs issue numbers`);
    if (x.worktree != null && !isStr(x.worktree)) errors.push(`${p}.worktree: needs a path or null`);
    if (x.ready != null && x.ready !== "failing") errors.push(`${p}.ready: needs "failing" or null`);
  });
  list("issues", (x, p) => {
    if (!common(x, p)) return;
    if (x.comments != null && !isNum(x.comments)) errors.push(`${p}.comments: needs a number`);
  });
  return errors;
}
