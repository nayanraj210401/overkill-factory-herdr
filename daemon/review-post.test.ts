// review-post.ts: the reviewer agent's outcome becomes your review on GitHub, pending by
// default, submitted per level, noise never sent. gh is a fake that records its calls.
import { test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, setRepo } from "./db.ts";
import type { Run } from "./runner.ts";
import { eventFor, levelOf, postReview } from "./review-post.ts";
import { formatErrors } from "./review-format.ts";
import { validateFile } from "./validate.ts";

const NOW = "2026-11-29T10:00:00Z";
const finding = (o: any) => ({ severity: "major", text: "t", file: null, line: null, ...o });
const outcome = (o: any = {}) => ({
  verdict: "request-changes", summary: "The retry loop never backs off.", evidence: "verified",
  findings: [
    finding({ text: "no backoff", file: "src/retry.ts", line: 12, evidence: "ran it: 100 calls in 1s" }),
    finding({ severity: "minor", text: "name is vague" }),
    finding({ severity: "nit", text: "trailing space", file: "src/a.ts", line: 3 }),
  ], ...o,
});

function setup(o: { yaml?: string; risk?: number; low?: boolean; pending?: boolean; out?: any } = {}) {
  process.env.FACTORY_HOME = mkdtempSync(join(tmpdir(), "home-"));
  const repo = mkdtempSync(join(tmpdir(), "repo-"));
  mkdirSync(join(repo, ".factory"), { recursive: true });
  writeFileSync(join(repo, ".factory/factory.yaml"), o.yaml ?? "name: t\n");
  const dir = mkdtempSync(join(tmpdir(), "factory-"));
  const db = open(join(dir, "factory.db"));
  setRepo(db, { slug: "acme/api", path: repo, lead: true });
  db.query(`INSERT INTO review_queue (repo, number, requested_at, low_risk, risk, reasons, title, author, url, additions, deletions, pending_review, checks, updated_at)
    VALUES ('acme/api', 7, ?, ?, ?, '[]', 't', 'sam', 'https://github.com/acme/api/pull/7', 5, 1, ?, '[]', ?)`).run(NOW, o.low ? 1 : 0, o.risk ?? 40, o.pending ? 1 : 0, NOW);
  mkdirSync(join(dir, "reviews"), { recursive: true });
  if (o.out !== null) writeFileSync(join(dir, "reviews/acme-api-7.json"), JSON.stringify(o.out ?? outcome()));
  return { db, dir, repo };
}

// gh that records each POST's body (read from the --input file before it is removed).
function gh(fail: (body: any, n: number) => boolean = () => false) {
  const posts: { argv: string[]; body: any }[] = [];
  const run: Run = (argv) => {
    const body = JSON.parse(readFileSync(argv[argv.indexOf("--input") + 1], "utf8"));
    posts.push({ argv, body });
    return fail(body, posts.length) ? { code: 1, out: "gh: Unprocessable Entity (HTTP 422)" } : { code: 0, out: JSON.stringify({ id: 99 }) };
  };
  return { run, posts };
}
const post = (s: ReturnType<typeof setup>, run: Run, log?: (m: string) => void) =>
  postReview(s.db, { slug: "acme/api", number: 7, dir: s.dir, run, now: NOW, log, commit: (fn) => s.db.transaction(fn)() });

test("pending by default: no event, inline comment on the line, verdict first in the summary, noise left out", () => {
  const s = setup(), g = gh();
  const r = post(s, g.run);
  expect(r).toMatchObject({ output: "pending", level: "medium", event: null, inline: 1, reviewId: 99 });
  expect(g.posts).toHaveLength(1);
  const { argv, body } = g.posts[0];
  expect(argv.slice(0, 5)).toEqual(["gh", "api", "repos/acme/api/pulls/7/reviews", "--method", "POST"]);
  expect(body.event).toBeUndefined();
  expect(body.comments).toEqual([{ path: "src/retry.ts", line: 12, side: "RIGHT", body: expect.stringContaining("Major") }]);
  expect(body.comments[0].body).toContain("ran it: 100 calls in 1s");
  expect(body.body.startsWith("**Verdict: Request changes**")).toBe(true);
  expect(body.body).toContain("The retry loop never backs off.");
  expect(body.body).toContain("name is vague"); // no file: lives in the summary
  expect(JSON.stringify(body)).not.toContain("trailing space"); // noise never reaches GitHub
  // the full record, noise included, stays on disk; the queue says a pending review is there
  expect(readFileSync(join(s.dir, "reviews/acme-api-7.REVIEW-DRAFT.md"), "utf8")).toContain("trailing space");
  expect((s.db.query("SELECT pending_review FROM review_queue WHERE number = 7").get() as any).pending_review).toBe(1);
  // what was posted reaches the memory store, so the outcome tracker can settle it
  const rows = s.db.query("SELECT kind, ref, outcome FROM memories WHERE repo = 'acme/api' AND pr = 7 ORDER BY id").all() as any[];
  expect(rows).toEqual([{ kind: "verdict", ref: null, outcome: null }, { kind: "review-comment", ref: "src/retry.ts:12", outcome: null }]);
});

test("submit sends the agent's verdict as an event; approve only at low, else a comment", () => {
  expect(eventFor("approve", "low")).toBe("APPROVE");
  expect(eventFor("approve", "medium")).toBe("COMMENT");
  expect(eventFor("approve", "high")).toBe("COMMENT");
  expect(eventFor("request-changes", "high")).toBe("REQUEST_CHANGES");
  expect(levelOf({ low_risk: 1, risk: 20 })).toBe("low");
  expect(levelOf({ low_risk: 0, risk: 40 })).toBe("medium");
  expect(levelOf({ low_risk: 0, risk: 60 })).toBe("high");

  const yaml = "name: t\nreview:\n  levels:\n    low: { output: submit }\n    medium: { output: submit }\n";
  const low = setup({ yaml, low: true, risk: 20, out: outcome({ verdict: "approve", findings: [] }) }), g1 = gh();
  expect(post(low, g1.run)).toMatchObject({ output: "submit", level: "low", event: "APPROVE" });
  expect(g1.posts[0].body.event).toBe("APPROVE");

  const med = setup({ yaml, out: outcome({ verdict: "approve", findings: [] }) }), g2 = gh();
  post(med, g2.run);
  expect(g2.posts[0].body.event).toBe("COMMENT");
  expect(g2.posts[0].body.body).toContain("posted as a comment");

  const high = setup({ yaml, risk: 80 }), g3 = gh(); // high is not in the yaml: pending
  expect(post(high, g3.run)).toMatchObject({ output: "pending", level: "high" });
});

test("turning submit on warns once, with the count of submitted reviews reverted later", () => {
  const s = setup({ yaml: "name: t\nreview:\n  levels:\n    medium: { output: submit }\n" });
  const logs: string[] = [];
  post(s, gh().run, (m) => logs.push(m));
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain("0 of 1 submitted reviews were reverted");
  // a second PR's submit says nothing more
  s.db.query("DELETE FROM review_posts_out").run();
  post(s, gh().run, (m) => logs.push(m));
  expect(logs).toHaveLength(1);
});

test("the same outcome posts once; a pending review already there is left alone", () => {
  const s = setup();
  post(s, gh().run);
  s.db.query("UPDATE review_queue SET pending_review = 0").run();
  expect(() => post(s, gh().run)).toThrow("already on GitHub");
  const t = setup({ pending: true });
  expect(() => post(t, gh().run)).toThrow("already have a pending review");
});

test("a comment outside the diff: GitHub refuses, and the findings go in the summary instead", () => {
  const s = setup(), g = gh((b) => b.comments.length > 0), logs: string[] = [];
  const r = post(s, g.run, (m) => logs.push(m));
  expect(g.posts).toHaveLength(2);
  expect(g.posts[1].body.comments).toEqual([]);
  expect(g.posts[1].body.body).toContain("`src/retry.ts:12`");
  expect(r.inline).toBe(0);
  expect(logs[0]).toContain("refused the inline comments");
  // a failure with nothing inline is an error, and nothing is recorded
  const t = setup({ out: outcome({ findings: [finding({ text: "x" })] }) });
  expect(() => post(t, gh(() => true).run)).toThrow("gh api reviews failed");
  expect(t.db.query("SELECT COUNT(*) AS n FROM review_posts_out").get()).toEqual({ n: 0 });
  expect(existsSync(join(t.dir, "reviews/acme-api-7.REVIEW-DRAFT.md"))).toBe(false);
});

test("no outcome file, or one that breaks the contract, posts nothing", () => {
  const none = setup({ out: null }), g = gh();
  expect(() => post(none, g.run)).toThrow("the reviewer agent hasn't run");
  const bad = setup({ out: { verdict: "maybe", findings: [] } });
  expect(() => post(bad, g.run)).toThrow("breaks the contract");
  expect(g.posts).toHaveLength(0);
});

test("review.format: your template shapes the comment and summary; one that doesn't parse stops the post", () => {
  const s = setup({ yaml: "name: t\nreview:\n  format: .factory/review-format.md\n" });
  writeFileSync(join(s.repo, ".factory/review-format.md"), "## Comment\n\n[{{severity}}] {{text}}\n\n## Summary\n\n{{verdict}} / {{count}} findings. {{main}}\n");
  const g = gh();
  post(s, g.run);
  expect(g.posts[0].body.comments[0].body).toBe("[Major] no backoff");
  expect(g.posts[0].body.body.startsWith("Request changes / 2 findings.")).toBe(true);

  writeFileSync(join(s.repo, ".factory/review-format.md"), "## Comment\n\n{{text}} {{colour}}\n");
  s.db.query("DELETE FROM review_posts_out").run();
  s.db.query("UPDATE review_queue SET pending_review = 0").run();
  expect(() => post(s, gh().run)).toThrow("does not parse");
});

test("factory validate: review.levels and review.format are known keys, and the format file is checked", () => {
  expect(validateFile("factory.yaml", "name: x\nreview:\n  levels:\n    low: { output: submit }\n  format: .factory/review-format.md\n")).toEqual([]);
  expect(validateFile("factory.yaml", "name: x\nreview:\n  levels:\n    low: { output: auto }\n")[0]).toContain("levels.low.output");
  expect(validateFile("factory.yaml", "name: x\nreview:\n  levels:\n    extreme: { output: submit }\n").length).toBe(1);
  expect(validateFile("review-format.md", "## Comment\n{{text}}\n## Summary\n{{verdict}}\n")).toEqual([]);
  expect(formatErrors("just text")).toHaveLength(2);
  expect(validateFile("review-format.md", "## Comment\n{{text}}\n## Summary\nno verdict here\n")[0]).toContain("{{verdict}}");
});
