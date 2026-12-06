// The babysitter on the Ticket page, as pure helpers over a status.json ticket (daemon/babysit.ts writes
// `round`; `pr` and `prs` are the watcher's). No Herdr imports, so the mods and `node --test` share it.
import { ago } from "./model.js";

// The daemon's verdict words (fix | pushback | escalate) to the page's three classes.
export function verdictClass(v) {
  return v === "fix" ? "fix" : v === "pushback" ? "push" : v === "escalate" ? "esc" : "";
}

const WORD = { fix: "fix", pushback: "push back", escalate: "escalate" };
const BY = { you: "you", "pre-judge": "pre-judge", babysitter: "babysitter" };
const STATE = { judging: "judging", fixing: "fixing", fixed: "fixed", replying: "reply goes out after the fixes", replied: "replied", "needs-you": "needs you" };
const CI = { pass: "CI green", fail: "CI red", running: "CI running", none: "no CI" };

// The watched PR, if any: the lead's, else the first ticket PR that is watched and not settled.
function watched(t) {
  const open = (p) => p && p.watched && p.number != null && p.state !== "merged" && p.state !== "closed";
  if (open(t?.pr)) return t.pr;
  return (t?.prs ?? []).find(open) ?? null;
}

// The watch line's parts (the PR's number and "checked 40s ago", "CI green", "review: changes requested"), or null with no
// watched PR. Parts the daemon has no data for (a conflict: it isn't stored) are left out, never guessed.
export function watchParts(t, now = Date.now()) {
  const p = watched(t);
  if (!p) return null;
  const review = (t.prs ?? []).find((x) => x.number === p.number)?.review;
  const parts = [p.checked_at ? `checked ${ago(p.checked_at, now)}` : "not checked yet"];
  if (p.ci) parts.push(p.ci === "fail" && p.ci_fail ? `CI red: ${p.ci_fail}` : CI[p.ci] ?? p.ci);
  if (review) parts.push(`review: ${review}`);
  return { number: p.number, parts, pr: p };
}

// "PR #277 · checked 40s ago · CI green · review: changes requested", or null with no watched PR.
export function watchLine(t, now = Date.now()) {
  const w = watchParts(t, now);
  return w ? [`PR #${w.number}`, ...w.parts].join(" · ") : null;
}

// The current round's comments as rows for the page: where it points, what was said, the verdict and its
// class, who decided, and where it stands. [] with no round.
export function roundRows(t) {
  return (t?.round?.comments ?? []).map((c) => ({
    id: c.id,
    command: `factory label ${t.id} C${c.id}`,
    author: c.author,
    where: c.path ? `${c.path}${c.line ? `:${c.line}` : ""}` : null,
    body: c.body,
    verdict: c.verdict ?? null,
    word: c.verdict ? WORD[c.verdict] ?? c.verdict : c.suggested ? `${WORD[c.suggested] ?? c.suggested}?` : "judging",
    cls: verdictClass(c.verdict ?? c.suggested),
    by: c.decided_by ? BY[c.decided_by] : null,
    state: c.state,
    status: c.state === "fixed" && c.sha ? `fixed ${c.sha}` : STATE[c.state] ?? c.state,
    sha: c.sha ?? null,
    needsYou: c.state === "needs-you",
  }));
}

// Which of the page's four babysitter views a ticket is in, or null (no watched PR, or the ticket is settled):
//   ask    a comment needs you (an escalation nobody has answered)
//   round  a round is open and comments are still being judged or fixed
//   away   the round is settled and it pushed back on something while you were away
//   watch  a PR is watched and nothing is in flight
export function bsState(t) {
  if (!t || t.state === "merged" || t.state === "closed") return null;
  const rows = roundRows(t);
  if (rows.some((r) => r.needsYou)) return "ask";
  if (t.round && !t.round.closed_at && rows.some((r) => r.state === "judging" || r.state === "fixing")) return "round";
  if (t.round?.away_pushbacks > 0) return "away";
  return watched(t) ? "watch" : null;
}
