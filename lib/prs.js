// The PR and issue data layer's model: gh's JSON folded into the `prs` and `issues` arrays of
// status.json (shape checked in lib/status.js). Pure, so the mods and `node --test` share it.
// The daemon syncs the raw rows once a minute (daemon/prsync.ts); linking them to the factory's
// tickets happens at every status write, from the tickets it has just built.

export const PR_LIMIT = 50;
export const ISSUE_LIMIT = 50;
export const PR_FIELDS = "number,title,author,url,isDraft,headRefName,baseRefName,labels,statusCheckRollup,additions,deletions,changedFiles,reviewDecision,body,updatedAt";
export const ISSUE_FIELDS = "number,title,url,labels,body,author,comments,createdAt,updatedAt";

// GitHub's check rollup folded into pass | fail | running | none, with the failing checks'
// names (up to three): the sidebar's CI dot (lib/sidebar.js) and its tooltip read these.
export function ciOf(rollup) {
  const one = (c) => {
    const s = String(c?.state ?? c?.conclusion ?? "").toUpperCase();
    if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(s)) return "pass";
    if (["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "STARTUP_FAILURE"].includes(s)) return "fail";
    if (["PENDING", "QUEUED", "IN_PROGRESS", "WAITING", "PENDING_INPUT"].includes(s)) return "running";
    return "none";
  };
  const checks = (rollup ?? []).map((c) => ({ state: one(c), name: c?.name ?? c?.context ?? "" }));
  if (!checks.length) return { ci: "none", fail: null, checks };
  const fail = checks.filter((c) => c.state === "fail");
  const ci = fail.length ? "fail" : checks.some((c) => c.state === "running") ? "running" : "pass";
  return { ci, fail: fail.length ? fail.map((c) => c.name).filter(Boolean).slice(0, 3).join(", ") : null, checks };
}

const labelsOf = (v) => (v ?? []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);

// Issue numbers a PR body closes ("Closes #12", "fixes #3", "Resolved #4"), in order, once each.
export function closesOf(body) {
  const out = [];
  for (const m of String(body ?? "").matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:[\w.-]+\/[\w.-]+)?#(\d+)/gi)) {
    const n = Number(m[1]);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

// A PR is yours when you wrote it or the factory opened it (its branches are factory/<id>-…).
export const factoryBranch = (branch) => /^factory\/(\d+)\b/.exec(branch ?? "");
export const wanted = (p, me) =>
  String(p?.author?.login ?? "").toLowerCase() === String(me).toLowerCase() || !!factoryBranch(p?.headRefName);

// One `gh pr list` row, as the daemon keeps it between syncs.
export function shapePr(raw, repo) {
  const { ci, fail } = ciOf(raw.statusCheckRollup);
  return {
    repo, number: raw.number, title: raw.title, url: raw.url,
    author: raw.author?.login ?? null,
    draft: !!raw.isDraft,
    branch: raw.headRefName ?? null, base: raw.baseRefName ?? null,
    labels: labelsOf(raw.labels),
    ci, ci_fail: fail,
    review: raw.reviewDecision ? String(raw.reviewDecision).toLowerCase() : null, // approved | changes_requested | review_required
    additions: raw.additions ?? 0, deletions: raw.deletions ?? 0, files: raw.changedFiles ?? 0,
    closes: closesOf(raw.body),
    updated_at: raw.updatedAt ?? null,
  };
}

export function shapeIssue(raw, repo) {
  return {
    repo, number: raw.number, title: raw.title, url: raw.url, labels: labelsOf(raw.labels),
    author: raw.author?.login ?? null, comments: Array.isArray(raw.comments) ? raw.comments.length : 0,
    body: raw.body ? String(raw.body).slice(0, 4000) : null, // the detail page's description; capped so status.json stays small
    created_at: raw.createdAt ?? null, updated_at: raw.updatedAt ?? null,
  };
}

// Newest first, capped, so the file stays small however busy the repo is.
export const newest = (rows, limit) =>
  [...rows].sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? ""))).slice(0, limit);

// Which factory ticket a PR belongs to: the ticket whose repo row holds this PR number, else its
// branch, else the factory/<id>- in the PR's own branch. `tickets` are status.json's, repos[] filled.
function ticketOf(p, tickets) {
  for (const t of tickets) {
    const r = (t.repos ?? []).find((x) => x.slug === p.repo);
    if (r && ((r.pr && r.pr.number === p.number) || (r.branch && r.branch === p.branch))) return { t, r };
  }
  const id = Number(factoryBranch(p.branch)?.[1]);
  const t = tickets.find((x) => x.id === id);
  return t ? { t, r: (t.repos ?? []).find((x) => x.slug === p.repo) ?? null } : null;
}

// ready: the ticket's own ready rules (daemon/ready.ts), only for a factory ticket's PR.
// "failing" while the ticket sits in its pr stage with rules unmet; otherwise null.
const readyOf = (t) => (t.state === "running" && t.stage === "pr" && / ready rules · /.test(t.detail ?? "") ? "failing" : null);

export function linkPrs(prs, tickets) {
  return prs.map((p) => {
    const hit = ticketOf(p, tickets);
    return { ...p, ticket: hit?.t.id ?? null, worktree: hit?.r?.worktree ?? null, ready: hit ? readyOf(hit.t) : null };
  });
}

// An issue's ticket: one that came from it (the ticket's own branch or a PR of it closes it).
export function linkIssues(issues, prs) {
  return issues.map((i) => ({ ...i, ticket: prs.find((p) => p.repo === i.repo && p.ticket != null && p.closes.includes(i.number))?.ticket ?? null }));
}

// A ticket's PRs, one per repo it works in: what each is (merged, blocked, ready, or still
// waiting on its checks), and the ticket's rollup, worst first. `merged` only when every PR is;
// `blocked` when any open PR has failing CI or changes requested; `partial` when some merged and
// the rest haven't; `ready` when every open PR is ready; else `open`; `none` with no PR.
export function prReady(p) {
  if (p.state === "merged" || p.state === "closed") return false;
  return p.ci !== "fail" && p.ci !== "running" && p.review !== "changes_requested";
}

export function rollupPrs(prs) {
  const total = prs.length;
  const merged = prs.filter((p) => p.state === "merged").length;
  const text = (state) => ({ state, merged, total, text: state === "partial" ? `partial (${merged}/${total})` : state });
  if (!total) return text("none");
  if (merged === total) return text("merged");
  const open = prs.filter((p) => p.state !== "merged");
  if (open.some((p) => p.ci === "fail" || p.review === "changes_requested" || p.state === "closed")) return text("blocked");
  if (merged) return text("partial");
  return text(open.every((p) => p.ready ?? prReady(p)) ? "ready" : "open");
}
