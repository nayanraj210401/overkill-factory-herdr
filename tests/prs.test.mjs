import { test } from "node:test";
import assert from "node:assert/strict";
import { closesOf, wanted, shapePr, shapeIssue, newest, linkPrs, linkIssues } from "../lib/prs.js";
import { validateStatus } from "../lib/status.js";

const raw = (o = {}) => ({
  number: 7, title: "Slugify", url: "https://github.com/a/b/pull/7", author: { login: "me" }, isDraft: false,
  headRefName: "factory/12-slugify", baseRefName: "develop", labels: [{ name: "bug" }],
  statusCheckRollup: [{ name: "t", conclusion: "FAILURE" }, { name: "l", state: "SUCCESS" }],
  additions: 10, deletions: 2, changedFiles: 3, reviewDecision: "CHANGES_REQUESTED", body: "Closes #4\nfixes a/b#5, closes #4", updatedAt: "2026-11-29T10:00:00Z", ...o,
});

test("a PR row: CI, labels, review, diff size and the issues its body closes", () => {
  const p = shapePr(raw(), "a/b");
  assert.deepEqual([p.ci, p.ci_fail, p.labels, p.review, p.additions, p.deletions, p.files, p.closes], ["fail", "t", ["bug"], "changes_requested", 10, 2, 3, [4, 5]]);
  assert.equal(shapePr(raw({ statusCheckRollup: [] }), "a/b").ci, "none");
  assert.equal(shapePr(raw({ reviewDecision: "" }), "a/b").review, null);
  assert.deepEqual(closesOf("no keyword #9"), []);
});

test("only your PRs and the factory's are kept", () => {
  assert.ok(wanted(raw(), "ME"));
  assert.ok(wanted(raw({ author: { login: "bot" } }), "me")); // factory branch
  assert.ok(!wanted(raw({ author: { login: "bot" }, headRefName: "feature/x" }), "me"));
});

test("a PR links to its ticket by repo row, then by branch; ready shows only unmet rules", () => {
  const t = (o) => ({ id: 12, state: "running", stage: "pr", detail: "4 of 5 ready rules · template: PR.md is missing", repos: [{ slug: "a/b", pr: { number: 7 }, branch: "factory/12-slugify", worktree: "/w/12" }], ...o });
  const [p] = linkPrs([shapePr(raw(), "a/b")], [t()]);
  assert.deepEqual([p.ticket, p.worktree, p.ready], [12, "/w/12", "failing"]);
  const [q] = linkPrs([shapePr(raw({ number: 8, headRefName: "factory/12-x" }), "a/b")], [t({ state: "ready", repos: [{ slug: "a/b", pr: null, branch: "other", worktree: "/w" }] })]);
  assert.deepEqual([q.ticket, q.ready], [12, null]);
  const [r] = linkPrs([shapePr(raw({ headRefName: "mine" }), "a/b")], []);
  assert.deepEqual([r.ticket, r.worktree, r.ready], [null, null, null]);
});

test("an issue links to the ticket whose PR closes it; newest first, capped", () => {
  const prs = linkPrs([shapePr(raw(), "a/b")], [{ id: 12, state: "running", repos: [{ slug: "a/b", pr: { number: 7 } }] }]);
  const issues = linkIssues([shapeIssue({ number: 4, title: "x", url: "https://github.com/a/b/issues/4", labels: ["p1"] }, "a/b"), shapeIssue({ number: 6, title: "y", url: "https://github.com/a/b/issues/6" }, "a/b")], prs);
  assert.deepEqual(issues.map((i) => i.ticket), [12, null]);
  assert.deepEqual(newest([{ updated_at: "1" }, { updated_at: "3" }, { updated_at: "2" }], 2).map((x) => x.updated_at), ["3", "2"]);
});

test("status.json's prs and issues are checked; an older file without them still reads", () => {
  const base = JSON.parse(JSON.stringify({ version: 1 }));
  const prs = linkPrs([shapePr(raw(), "a/b")], []);
  const issues = linkIssues([shapeIssue({ number: 4, title: "x", url: "https://github.com/a/b/issues/4" }, "a/b")], prs);
  const errs = (s) => validateStatus({ ...base, ...s }).filter((e) => /^(prs|issues)/.test(e));
  assert.deepEqual(errs({ prs, issues }), []);
  assert.deepEqual(errs({}), []);
  assert.ok(errs({ prs: [{ ...prs[0], ci: "bad" }] }).some((e) => /prs\[0\].ci/.test(e)));
  assert.ok(errs({ prs: [prs[0], prs[0]] }).some((e) => /appears twice/.test(e)));
  assert.ok(errs({ issues: [{ number: 1 }] }).some((e) => /issues\[0\]/.test(e)));
});

test("rollupPrs: worst first; merged only when every PR is", async () => {
  const { rollupPrs } = await import("../lib/prs.js");
  const p = (state, ci = "pass", review = null) => ({ state, ci, review });
  assert.equal(rollupPrs([]).state, "none");
  assert.equal(rollupPrs([p("open"), p("open")]).state, "ready");
  assert.equal(rollupPrs([p("open"), p("open", "running")]).state, "open");
  assert.equal(rollupPrs([p("open"), p("open", "fail")]).state, "blocked");
  assert.equal(rollupPrs([p("open", "pass", "changes_requested")]).state, "blocked");
  assert.deepEqual(rollupPrs([p("merged"), p("open")]), { state: "partial", merged: 1, total: 2, text: "partial (1/2)" });
  assert.equal(rollupPrs([p("merged"), p("open", "fail")]).state, "blocked");
  assert.equal(rollupPrs([p("merged"), p("merged")]).state, "merged");
});
