// Output to GitHub (plan: Peer review, step 7). The reviewer agent's outcome file for a PR
// (reviews/<owner>-<repo>-<number>.json, lib/reviews.js parseOutcome) becomes a review on the PR:
//   pending (the default at every level): a review with no event, so only you see it until you
//     open the PR, adjust it and submit.
//   submit (review.levels.<level>.output): the review goes out as you, with the agent's verdict.
//     approve is allowed for low only; at medium and high an Approve verdict is posted as Comment.
// Noise never reaches GitHub; the full record stays in reviews/<owner>-<repo>-<number>.REVIEW-DRAFT.md.
import { recordReview } from "./review-outcomes.ts";
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getMeta, setMeta } from "./db.ts";
import { readFactory, type Run } from "./runner.ts";
import { DEFAULT_FORMAT, fill, parseFormat, type Format } from "./review-format.ts";
import { parseOutcome, HIGH_RISK } from "../lib/reviews.js";

export type Level = "low" | "medium" | "high";
const EVENT = { "request-changes": "REQUEST_CHANGES", comment: "COMMENT", approve: "APPROVE" } as const;
const VERDICT_TEXT = { "request-changes": "Request changes", comment: "Comment", approve: "Approve" } as const;

// low_risk is the daemon's call (small, clean checks, no sensitive path); from HIGH_RISK up reads high.
export const levelOf = (r: { low_risk: number | boolean; risk: number }): Level => (r.low_risk ? "low" : r.risk >= HIGH_RISK ? "high" : "medium");

// The event a submit sends: approve only when the PR is low risk.
export const eventFor = (verdict: keyof typeof EVENT, level: Level) =>
  verdict === "approve" && level !== "low" ? EVENT.comment : EVENT[verdict];

const SEVERITY_LABEL: Record<string, string> = { blocker: "Blocker", major: "Major", minor: "Minor", nit: "Nit" };

// review.format's file, else the built-in. A file that doesn't parse stops the post.
export function loadFormat(repoPath: string, file?: string): Format {
  if (!file) return parseFormat(DEFAULT_FORMAT).format!;
  const path = file.startsWith("/") ? file : join(repoPath, file);
  if (!existsSync(path)) throw new Error(`review.format: ${file} does not exist`);
  const r = parseFormat(readFileSync(path, "utf8"));
  if (!r.format) throw new Error(`review.format ${file} does not parse: ${r.errors.join("; ")}`);
  return r.format;
}

type Finding = { kind: string; severity?: string; text: string; file?: string | null; line?: number | null; evidence?: string | null };

const commentBody = (f: Finding, fmt: Format) => fill(fmt.comment, {
  severity: SEVERITY_LABEL[f.severity ?? ""] ?? (f.kind === "must-fix" ? "Must fix" : "Suggestion"), text: f.text,
  evidence: f.evidence ? `Evidence: ${f.evidence}` : "", file: f.file, line: f.line,
});

// The draft: everything the reviewer found, noise included, for you to read beside the PR.
export function draftOf(o: { slug: string; number: number; verdict: keyof typeof EVENT; summary: string | null; findings: Finding[] }) {
  const line = (f: Finding) => `- [${f.severity ?? f.kind}] ${f.file ? `${f.file}${f.line ? `:${f.line}` : ""}: ` : ""}${f.text}${f.evidence ? ` (evidence: ${f.evidence})` : ""}`;
  return `# Review draft: ${o.slug}#${o.number}\n\nVerdict: ${VERDICT_TEXT[o.verdict]}\n\n${o.summary ?? ""}\n\n## Findings\n\n${o.findings.map(line).join("\n") || "none"}\n`;
}

export type Posted = { output: "pending" | "submit"; level: Level; event: string | null; inline: number; folded: number; reviewId: number | null; warning?: string };

// Posts the PR's outcome as your review. gh runs outside the transaction; `commit` stamps the
// rows after, like approvePr. The same outcome never posts twice, and a PR you already have a
// pending review on is left alone (GitHub allows one).
export function postReview(db: Database, o: { slug: string; number: number; dir: string; run: Run; now: string; commit: (fn: () => void) => void; log?: (s: string) => void; repoPath?: string }): Posted {
  const row = db.query("SELECT * FROM review_queue WHERE repo = ? AND number = ?").get(o.slug, o.number) as any;
  if (!row) throw new Error(`${o.slug}#${o.number} is not in the review queue; reviews.json only holds what the daemon found`);
  if (row.approved_at) throw new Error(`${o.slug}#${o.number} is already approved`);
  const base = join(o.dir, "reviews", `${o.slug.replace("/", "-")}-${o.number}`);
  if (!existsSync(`${base}.json`)) throw new Error(`${o.slug}#${o.number} has no review yet (${base}.json): the reviewer agent hasn't run`);
  const text = readFileSync(`${base}.json`, "utf8");
  const parsed = parseOutcome(text);
  if (!parsed.out) throw new Error(`${base}.json breaks the contract: ${parsed.error}`);
  const out = parsed.out as { verdict: keyof typeof EVENT; summary: string | null; findings: Finding[] };
  const sha = createHash("sha256").update(text).digest("hex").slice(0, 16);
  if (db.query("SELECT 1 FROM review_posts_out WHERE repo = ? AND number = ? AND outcome_sha = ?").get(o.slug, o.number, sha))
    throw new Error(`${o.slug}#${o.number}: this review is already on GitHub; a new round writes a new outcome`);
  if (row.pending_review) throw new Error(`${o.slug}#${o.number}: you already have a pending review there; submit or delete it first (GitHub allows one)`);

  const repoPath = o.repoPath ?? (db.query("SELECT path FROM repos WHERE slug = ?").get(o.slug) as { path: string } | null)?.path;
  if (!repoPath) throw new Error(`${o.slug} is not one of this factory's repos`);
  const cfg = readFactory(repoPath).review ?? {};
  const fmt = loadFormat(repoPath, cfg.format);
  const level = levelOf(row);
  const output = cfg.levels?.[level]?.output ?? "pending";

  // Noise stays in the draft. Findings with a file and line go inline; the rest into the summary.
  const posted = out.findings.filter((f) => f.kind !== "noise");
  const inline = posted.filter((f) => f.file && Number.isInteger(f.line));
  const loose = posted.filter((f) => !inline.includes(f));
  const event = output === "submit" ? eventFor(out.verdict, level) : null;
  const summaryOf = (fold: Finding[]) => fill(fmt.summary, {
    verdict: VERDICT_TEXT[out.verdict] + (output === "submit" && out.verdict === "approve" && level !== "low" ? " (posted as a comment: approve is for low-risk PRs)" : ""),
    main: out.summary ?? "", count: posted.length,
    findings: fold.map((f) => `- ${f.file ? `\`${f.file}${f.line ? `:${f.line}` : ""}\` ` : ""}${commentBody(f, fmt)}`).join("\n"),
  });

  const scratch = mkdtempSync(join(tmpdir(), "review-post-"));
  const send = (fold: Finding[], comments: Finding[]) => {
    const body: Record<string, unknown> = {
      body: summaryOf(fold),
      comments: comments.map((f) => ({ path: f.file, line: f.line, side: "RIGHT", body: commentBody(f, fmt) })),
    };
    if (event) body.event = event; // no event: GitHub keeps it pending
    const file = join(scratch, "review.json");
    writeFileSync(file, JSON.stringify(body));
    return o.run(["gh", "api", `repos/${o.slug}/pulls/${o.number}/reviews`, "--method", "POST", "--input", file]);
  };
  let r: { code: number; out: string };
  let folded = loose.length;
  let inlineSent = inline.length;
  try {
    r = send(loose, inline);
    // A comment on a line outside the diff makes GitHub refuse the whole review: say them in the summary instead.
    if (r.code !== 0 && inline.length) {
      o.log?.(`factory: ${o.slug}#${o.number}: GitHub refused the inline comments (${r.out.slice(0, 120)}); posting them in the summary`);
      r = send(posted, []);
      folded = posted.length;
      inlineSent = 0;
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
  if (r.code !== 0) throw new Error(`gh api reviews failed: ${r.out.slice(0, 200)}`);
  let reviewId: number | null = null;
  try { const id = JSON.parse(r.out).id; reviewId = Number.isInteger(id) ? id : null; } catch { /* gh printed something else */ }

  writeFileSync(`${base}.REVIEW-DRAFT.md`, draftOf({ slug: o.slug, number: o.number, ...out }));
  let warning: string | undefined;
  o.commit(() => {
    db.query("INSERT INTO review_posts_out (repo, number, level, output, event, verdict, outcome_sha, posted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(o.slug, o.number, level, output, event, out.verdict, sha, o.now);
    // The memory store learns what was posted, so the outcome tracker can settle it (review-outcomes.ts).
    recordReview(db, { agent: cfg.agent ?? "peer-reviewer", repo: o.slug, pr: o.number, ticket: row.ticket ?? null, verdict: out.verdict,
      comments: inline.map((f) => ({ path: f.file as string, line: f.line as number, text: commentBody(f, fmt) })), at: o.now });
    if (output === "pending") db.query("UPDATE review_queue SET pending_review = 1, updated_at = ? WHERE repo = ? AND number = ?").run(o.now, o.slug, o.number);
    if (output === "submit" && !getMeta(db, "review_submit_warned")) {
      setMeta(db, "review_submit_warned", o.now);
      warning = submitWarning(db);
    }
  });
  if (warning) o.log?.(warning);
  return { output, level, event, inline: inlineSent, folded, reviewId, warning };
}

// Said once, the first time a review is submitted without you: how many submitted ones were undone later.
export function submitWarning(db: Database) {
  const n = (db.query("SELECT COUNT(*) AS n FROM review_posts_out WHERE output = 'submit' AND reverted_at IS NOT NULL").get() as { n: number }).n;
  const all = (db.query("SELECT COUNT(*) AS n FROM review_posts_out WHERE output = 'submit'").get() as { n: number }).n;
  return `factory: review output is "submit": reviews go out as you without your read. ${n} of ${all} submitted reviews were reverted later. Set review.levels.<level>.output back to pending to read them first`;
}
