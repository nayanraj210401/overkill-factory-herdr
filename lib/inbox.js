// The Work inbox's model (ticket #10023): what needs you, in five buckets, from status.json's
// prs, issues and tickets (lib/prs.js) and reviews.json's queue. Pure, so `node --test` and the page share it.

export const BUCKETS = [
  { key: "merge", title: "Ready to merge", hint: "every rule passed" },
  { key: "fix", title: "Needs a fix", hint: "CI failing or changes requested" },
  { key: "review", title: "Review requested", hint: "someone asked you" },
  { key: "work", title: "Factory is working", hint: "ticket running; PR draft or not open yet" },
  { key: "backlog", title: "Issues waiting for the factory", hint: "assigned to you, no ticket" },
];
export const STEPS = ["Issue", "Ticket", "PR", "Merge"];
const LIVE = ["merged", "dropped"];

// Why a PR is sent back: the note `factory send-back` needs, built from the failure.
export const sendBackNote = (p) => (p.ci === "fail" ? `CI failing: ${p.ci_fail || "a check"}` : "Changes requested on the PR");

// A PR's bucket. A factory PR acts (merge, send back) only once its ticket is ready; before that
// the factory is still working on it. A hand-made PR is read-only: Open PR.
function bucketOf(p, ticket) {
  if (p.draft) return "work";
  if (p.ticket != null && ticket?.state !== "ready") return "work";
  if (p.ci === "fail" || p.review === "changes_requested") return "fix";
  if (p.ci === "running") return "work";
  return "merge";
}

function prAction(bucket, p) {
  if (p.ticket == null || bucket === "work") return p.ticket != null ? { kind: "open-ticket", label: "Open ticket" } : { kind: "open-pr", label: "Open PR" };
  return bucket === "merge" ? { kind: "merge", label: "Squash and merge" } : { kind: "send-back", label: "Send back to agent", note: sendBackNote(p) };
}

// Where a row sits in Issue > Ticket > PR > Merge.
const stepOf = (r) => (r.bucket === "backlog" ? 0 : r.kind === "ticket" ? 1 : r.bucket === "merge" ? 3 : 2);

const rows = (s, reviews) => {
  const tickets = new Map((s?.tickets ?? []).map((t) => [t.id, t]));
  const prs = (s?.prs ?? []).map((p) => {
    const bucket = bucketOf(p, tickets.get(p.ticket));
    return { id: `pr:${p.repo}#${p.number}`, kind: "pr", bucket, repo: p.repo, number: p.number, title: p.title, url: p.url, ticket: p.ticket,
      ci: p.ci, additions: p.additions, deletions: p.deletions, files: p.files, labels: p.labels, updated_at: p.updated_at, action: prAction(bucket, p) };
  });
  const hasPr = new Set(prs.map((r) => r.ticket).filter((x) => x != null));
  const noPr = (s?.tickets ?? []).filter((t) => !LIVE.includes(t.state) && !t.pr && !hasPr.has(t.id)).map((t) => ({
    id: `ticket:${t.id}`, kind: "ticket", bucket: "work", number: t.id, title: t.title, ticket: t.id, ci: "none", labels: [], updated_at: t.updated_at,
    action: { kind: "open-ticket", label: "Open ticket" } }));
  const issues = (s?.issues ?? []).filter((i) => i.ticket == null).map((i) => ({
    id: `issue:${i.repo}#${i.number}`, kind: "issue", bucket: "backlog", repo: i.repo, number: i.number, title: i.title, url: i.url, ticket: null,
    ci: "none", labels: i.labels, updated_at: i.updated_at, action: { kind: "send", label: "Send to factory" } }));
  const asked = (reviews?.prs ?? []).map((p) => ({
    id: `review:${p.repo}#${p.number}`, kind: "review", bucket: "review", repo: p.repo, number: p.number, title: p.title, url: p.url, ticket: null,
    ci: p.checks?.some((c) => c.status === "fail") ? "fail" : p.checks?.length ? "pass" : "none", additions: p.additions, deletions: p.deletions, labels: [], updated_at: p.requested_at,
    action: p.verdict ? { kind: "open-review", label: "Open review" } : { kind: "start-review", label: "Start review" } }));
  return [...prs, ...noPr, ...issues, ...asked].map((r) => ({ ...r, step: stepOf(r) }));
};

// The buckets in order, each with its rows (newest first) after the search filter, empty ones kept.
export function shapeInbox(s, reviews, q = "") {
  const needle = q.trim().toLowerCase();
  const kept = rows(s, reviews).filter((r) => !needle || `${r.title} #${r.number}`.toLowerCase().includes(needle));
  const buckets = BUCKETS.map((b) => ({ ...b, rows: kept.filter((r) => r.bucket === b.key).sort((a, c) => String(c.updated_at ?? "").localeCompare(String(a.updated_at ?? ""))) }));
  return { buckets, all: buckets.flatMap((b) => b.rows) };
}

// What a row's button runs: the factory CLI's args, or null when it only navigates.
export function cliArgs(r) {
  const a = r.action.kind;
  if (a === "merge") return ["merge", String(r.ticket)];
  if (a === "send-back") return ["send-back", String(r.ticket), r.action.note];
  if (a === "start-review") return ["review", "run", `${r.repo}#${r.number}`];
  if (a === "send") return ["new", `#${r.number}`];
  return null;
}

export const badgeCount = (s, reviews) => rows(s, reviews).filter((r) => ["merge", "fix", "review"].includes(r.bucket)).length;
