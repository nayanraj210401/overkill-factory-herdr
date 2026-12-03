// The ready rules (plan: Autonomy). A PR opens only when each rule passes; a rule
// the factory can't check yet is "skipped" and named in the PR, never silently passed.
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Run } from "./runner.ts";
import { needLead } from "./db.ts";
import { LOCAL_IDS } from "./intake.ts";
import { repairFor } from "./broken.ts";
import { journal } from "./journal.ts";

// "broken": a check the rule counts can't run (broken.ts). It doesn't block the PR, which
// says so; gate: auto won't merge it.
export type Rule = { rule: string; result: "pass" | "fail" | "skipped" | "broken"; detail: string; fix?: string };

// What to do about a red rule, in a few words. Shown by `factory ready` and `factory stage-done`.
const FIX: Record<string, (d: string) => string> = {
  evidence: (d) => d.startsWith("failing") ? "fix the failing checks, then run them again" : "run the checks again",
  quality_floor: () => "fix the failing check, then run the checks again",
  budget: () => "raise the budget or drop the ticket",
  template: () => "fix PR.md",
  holdout: (d) => d.startsWith("hidden checks fail") ? "fix what the hidden checks found" : "ask the verify agent for a fresh verdict",
  review: (d) => d.includes("block") ? "fix the blockers the reviewers named" : "ask the review agent for a fresh verdict",
  cross_check: () => "run the checks again",
};
export const ruleLine = (r: Rule) => `${r.rule}: ${r.detail}${r.fix ? `: ${r.fix}` : ""}`;

// PRD 6.3: one plain sentence first, then the fields a reviewer needs.
const PR_FIELDS = ["What changed", "Why", "How it was verified", "Risk"];
export function templateProblems(md: string | null) {
  if (!md?.trim()) return ["PR.md is missing"];
  const [first, ...rest] = md.trim().split("\n");
  const problems: string[] = [];
  if (first.startsWith("#") || !/[.!?]$/.test(first.trim())) problems.push("PR.md must open with one plain sentence");
  for (const f of PR_FIELDS) if (!new RegExp(`\\*\\*${f}:?\\*\\*|^#+\\s*${f}`, "mi").test(rest.join("\n"))) problems.push(`PR.md has no "${f}"`);
  return problems;
}

export type VerdictKind = "holdout" | "review";
// The agent roles whose stage must end with a verdict, and the verdict they give.
export const VERDICT_OF_ROLE: Record<string, VerdictKind> = { verify: "holdout", review: "review" };

// `factory verdict`: a checker or reviewer agent reports. The vote is the open
// session's agent's unless --by names another voter.
// `stage`: the session's own stage (FACTORY_STAGE), so a verdict from one branch of a parallel
// group goes on that branch's session, not on whichever sibling started last.
export function recordVerdict(db: Database, o: { id: number; kind: VerdictKind; result: "PASS" | "FAIL"; detail: string | null; by?: string | null; now: string; stage?: string }) {
  if (!db.query("SELECT 1 FROM ticket_lead WHERE id = ?").get(o.id)) throw new Error(`no ticket ${o.id}`);
  const latest = (stage: string | null) => db.query(`SELECT id, agent FROM sessions WHERE ticket = ? AND ended_at IS NULL${stage ? " AND stage = ?" : ""} ORDER BY id DESC LIMIT 1`)
    .get(...(stage ? [o.id, stage] : [o.id])) as { id: number; agent: string | null } | null;
  const s = (o.stage ? latest(o.stage) : null) ?? latest(null);
  const voter = o.by ?? s?.agent ?? "you";
  db.query("INSERT INTO verdicts (ticket, session, kind, voter, result, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(o.id, s?.id ?? null, o.kind, voter, o.result, o.detail, o.now);
  journal(db, { ticket: o.id, session: s?.id ?? null, kind: "verdict", text: `${o.kind} ${o.result} from ${voter}${o.detail ? `: ${o.detail}` : ""}`, at: o.now });
  return voter;
}

// Each voter's latest verdict, counted only if it is newer than the last commit.
// Holdout: every hidden check run passes. Review: a majority reports no blockers.
// With no fresh verdict, the rule fails when the blueprint has a stage that should
// have given one, and is skipped when it has none.
function verdictRule(db: Database, id: number, kind: VerdictKind, lastCommit: string, expected: boolean): Rule {
  const rows = db.query(`SELECT voter, result, detail, at FROM verdicts v WHERE ticket = ? AND kind = ? AND id = (SELECT MAX(id) FROM verdicts WHERE ticket = v.ticket AND kind = v.kind AND voter = v.voter)`)
    .all(id, kind) as { voter: string; result: string; detail: string | null; at: string }[];
  const fresh = rows.filter((r) => !lastCommit || Date.parse(r.at) >= Date.parse(lastCommit));
  const who = kind === "holdout" ? "checker" : "reviewer";
  if (!fresh.length) {
    if (!expected) return { rule: kind, result: "skipped", detail: `the blueprint has no ${who} stage` };
    return { rule: kind, result: "fail", detail: rows.length ? `the ${who}'s verdict is older than the last commit` : `no ${who} verdict recorded` };
  }
  const fails = fresh.filter((r) => r.result !== "PASS");
  const why = fails[0]?.detail ? `: ${fails[0].detail}` : "";
  if (kind === "holdout")
    return fails.length ? { rule: kind, result: "fail", detail: `hidden checks fail${why}` } : { rule: kind, result: "pass", detail: "hidden checks pass" };
  const passes = fresh.length - fails.length;
  return passes * 2 > fresh.length
    ? { rule: kind, result: "pass", detail: `${passes} of ${fresh.length} reviewers report no blockers` }
    : { rule: kind, result: "fail", detail: `${fails.length} of ${fresh.length} reviewers block${why}` };
}

// `worktrees`: every repo's checkout; a commit in any of them makes older evidence stale.
export function readyRules(db: Database, o: { id: number; dir: string; worktrees: string[]; rules: string[]; run: Run; expects?: VerdictKind[]; cap?: { input: number; output: number } | null }): Rule[] {
  const t = db.query("SELECT * FROM ticket_lead WHERE id = ?").get(o.id) as Record<string, any>;
  const latest = db.query(`SELECT check_name, result, at FROM evidence e WHERE ticket = ? AND id = (SELECT MAX(id) FROM evidence WHERE ticket = e.ticket AND check_name = e.check_name)`).all(o.id) as { check_name: string; result: string; at: string }[];
  const lastCommit = o.worktrees.map((w) => o.run(["git", "-C", w, "log", "-1", "--format=%cI"]).out.trim())
    .filter((c) => !Number.isNaN(Date.parse(c))).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? "";
  // Each broken check, with its repair ticket.
  const brokenOf = (rows: typeof latest) => rows.filter((c) => c.result === "BROKEN").map((c) => { const fix = repairFor(db, c.check_name); return `${c.check_name}${fix ? ` (repair #${fix})` : ""}`; });
  const out: Rule[] = [];
  for (const rule of o.rules) {
    if (rule === "evidence") {
      const failing = latest.filter((c) => c.result === "FAIL").map((c) => c.check_name);
      const stale = latest.filter((c) => lastCommit && Date.parse(c.at) < Date.parse(lastCommit)).map((c) => c.check_name);
      const broken = brokenOf(latest);
      out.push(!latest.length ? { rule, result: "fail", detail: "no checks recorded" }
        : failing.length ? { rule, result: "fail", detail: `failing: ${failing.join(", ")}` }
        : stale.length ? { rule, result: "fail", detail: "older than the last commit" }
        : broken.length ? { rule, result: "broken", detail: `${latest.length - broken.length} checks pass after the last commit; check broken: ${broken.join(", ")}` }
        : { rule, result: "pass", detail: `${latest.length} checks pass after the last commit` });
    } else if (rule === "quality_floor") {
      const ran = latest.filter((c) => c.check_name !== "evidence");
      const broken = brokenOf(ran);
      out.push(ran.some((c) => c.result === "FAIL") ? { rule, result: "fail", detail: "a check fails" }
        : broken.length ? { rule, result: "broken", detail: `no check fails; check broken: ${broken.join(", ")}` }
        : { rule, result: "pass", detail: "no check fails" });
    } else if (rule === "budget") {
      const bin = Math.min(t.budget_in, o.cap?.input ?? Infinity);
      const bout = Math.min(t.budget_out, o.cap?.output ?? Infinity);
      const over = t.tokens_in > bin || t.tokens_out > bout;
      out.push({ rule, result: over ? "fail" : "pass", detail: `${t.tokens_in}/${bin} in, ${t.tokens_out}/${bout} out${o.cap ? " (away cap)" : ""}` });
    } else if (rule === "template") {
      const file = join(o.dir, "tickets", String(o.id), "PR.md");
      const problems = templateProblems(existsSync(file) ? readFileSync(file, "utf8") : null);
      out.push(problems.length ? { rule, result: "fail", detail: problems.join("; ") } : { rule, result: "pass", detail: "PR.md follows the template" });
    } else if (rule === "cross_check") {
      // Added for cross-repo tickets: the check across every repo's branch, run by the tests check.
      const c = latest.find((x) => x.check_name === "cross_check");
      out.push(!c ? { rule, result: "fail", detail: "the cross check hasn't run" }
        : c.result === "FAIL" ? { rule, result: "fail", detail: "the cross check fails" }
        : lastCommit && Date.parse(c.at) < Date.parse(lastCommit) ? { rule, result: "fail", detail: "the cross check is older than the last commit" }
        : c.result === "BROKEN" ? { rule, result: "broken", detail: `check broken: ${brokenOf([c])[0]}` }
        : { rule, result: "pass", detail: "the cross check passes on every repo's branch" });
    } else if (rule === "holdout" || rule === "review") {
      out.push(verdictRule(db, o.id, rule, lastCommit, o.expects?.includes(rule) ?? false));
    } else {
      out.push({ rule, result: "skipped", detail: "not a rule the factory knows" });
    }
  }
  for (const r of out) if (r.result === "fail") r.fix = FIX[r.rule]?.(r.detail);
  return out;
}

export const rulesPass = (rules: Rule[]) => rules.every((r) => r.result !== "fail");

// A ticket's PR body text: its PR.md.
export const prText = (dir: string, id: number) => readFileSync(join(dir, "tickets", String(id), "PR.md"), "utf8").trim();

// The PR title: PR.md's `<!-- title: ... -->` line (removed from the body), else the ticket title.
// GitHub rejects titles over 256 chars, so the fallback is cut with an ellipsis.
export function prTitle(md: string, ticketTitle: string) {
  const m = md.match(/^[ \t]*<!--\s*title:\s*(.*?)\s*-->[ \t]*\r?\n?/m);
  const body = m ? md.replace(m[0], "").trim() : md;
  const title = m?.[1] || ticketTitle;
  return { title: title.length > 256 ? `${title.slice(0, 255)}…` : title, body };
}

export const RULE_MARK: Record<Rule["result"], string> = { pass: "✓", skipped: "–", broken: "⚠", fail: "✗" };

// The PR body: PR.md, the other repos' PRs of a cross-repo change, the issue it closes,
// and the rule results. A broken check is said up front: the PR isn't proven by it.
export function prBody(md: string, rules: Rule[], others: { repo: string; pr: number | null }[] = [], closes: string | null = null) {
  const table = rules.map((r) => `- ${RULE_MARK[r.result]} ${r.rule}: ${r.detail}`).join("\n");
  const part = others.length ? `\n\n**Part of one change across repos:** ${others.map((x) => (x.pr ? `${x.repo}#${x.pr}` : x.repo)).join(", ")}` : "";
  const broken = rules.filter((r) => r.result === "broken");
  const warn = broken.length ? `\n\n> **⚠ check broken.** A check couldn't run, so it proves nothing about this change; a repair ticket is filed. This PR waits for a person even under \`gate: auto\`.\n> ${broken.map((r) => `${r.rule}: ${r.detail}`).join("\n> ")}` : "";
  return `${md.trim()}${part}${closes ? `\n\n${closes}` : ""}${warn}\n\n**Ready rules**\n${table}\n`;
}

// A ticket from an issue closes it when its PR merges, so tickets blocked by that issue
// go on (followIssues). The issue is in the lead repo: a cross-repo change closes it from
// the lead's PR only, by its full name. A goal has no issue to close.
export function closesIssue(db: Database, id: number, repo: { lead: number }, cross: boolean) {
  if (id >= LOCAL_IDS || !repo.lead) return null;
  return cross ? `Closes ${needLead(db).slug}#${id}` : `Closes #${id}`;
}

// All rules pass: push the ticket's branch and open the PR from PR.md as a draft, with the
// rule results appended. You asked for drafts: a PR turns ready for review only when it merges
// (mergeOnGithub runs `gh pr ready` before `gh pr merge`, for `m` and for the auto gate alike). Agents can't push; only the daemon does (plan: Hard stops).
export function openPr(db: Database, o: { id: number; dir: string; worktree: string; branch: string; rules: Rule[]; run: Run; existing?: number | null; others?: { repo: string; pr: number | null }[]; closes?: string | null; base?: string; draft?: boolean }) {
  const t = db.query("SELECT title FROM ticket_lead WHERE id = ?").get(o.id) as { title: string };
  const { title, body: md } = prTitle(prText(o.dir, o.id), t.title);
  const bodyFile = join(o.dir, "tickets", String(o.id), ".pr-body.md");
  mkdirSync(join(o.dir, "tickets", String(o.id)), { recursive: true });
  writeFileSync(bodyFile, prBody(md, o.rules, o.others, o.closes));
  const push = o.run(["git", "-C", o.worktree, "push", "-u", "origin", o.branch]);
  if (push.code !== 0) throw new Error(`git push failed: ${push.out}`);
  // A PR this branch already has: one a failed run opened before its rows rolled back.
  const found = o.existing ?? (Number(o.run(["gh", "pr", "list", "--head", o.branch, "--state", "open", "--json", "number", "-q", ".[0].number"], o.worktree).out) || null);
  // Sent back and fixed: the PR it already has gets the new commits and a fresh body.
  // A PR a person opened on the branch is adopted as it is: its description stays theirs.
  if (found != null && o.existing == null) return { number: found, adopted: true };
  if (found != null) {
    const edit = o.run(["gh", "pr", "edit", String(found), "--body-file", bodyFile], o.worktree);
    if (edit.code !== 0) throw new Error(`gh pr edit failed: ${edit.out}`);
    return { number: found, adopted: false };
  }
  const pr = o.run(["gh", "pr", "create", ...(o.draft === false ? [] : ["--draft"]), "--head", o.branch, ...(o.base ? ["--base", o.base] : []), "--title", title, "--body-file", bodyFile], o.worktree);
  if (pr.code !== 0) throw new Error(`gh pr create failed: ${pr.out}`);
  const number = Number(pr.out.match(/\/pull\/(\d+)/)?.[1]);
  if (!number) throw new Error(`gh pr create printed no PR link: ${pr.out}`);
  return { number, adopted: false };
}
