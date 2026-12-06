import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateReviews, parseOutcome, parseReviews, shapeReviews, splitFindings, reviewCount, riskLevel, findingsTally, age, approveAsk, startAsk, label, key, fitText } from "../lib/reviews.js";
import { keyAction } from "../lib/keys.js";

const whole = JSON.parse(readFileSync(new URL("../fixtures/acme-api/reviews.json", import.meta.url), "utf8"));
// The queue's five PRs; the three that have review tickets (`ticket` set) are tested in ticketreview.test.mjs.
const fixture = { ...whole, prs: whole.prs.filter((p) => p.ticket == null) };
const copy = () => structuredClone(fixture);

test("the fixture's reviews.json passes the contract", () => {
  assert.deepEqual(validateReviews(fixture), []);
});

test("bad data is refused, one line per problem", () => {
  assert.match(validateReviews({})[0], /version/);
  const d = copy();
  d.prs[0].findings = [{ kind: "nit", text: "x" }];
  d.prs[1].evidence = "maybe";
  d.prs.push(copy().prs[0]);
  const errors = validateReviews(d);
  assert.ok(errors.some((e) => /prs\[0\].findings\[0\]/.test(e)));
  assert.ok(errors.some((e) => /prs\[1\].evidence/.test(e)));
  assert.ok(errors.some((e) => /acme\/api#88 appears twice/.test(e)));
});

test("the fast lane is the low-risk PRs, ahead of the rest, which run highest risk first", () => {
  const { fastLane, queue, all } = shapeReviews(fixture);
  assert.deepEqual(fastLane.map(key), ["acme/api#91", "acme/api#88"]);
  assert.deepEqual(queue.map(key), ["acme/api#95", "acme/web#93", "acme/api#90"]);
  assert.deepEqual(all.map(key), [...fastLane, ...queue].map(key));
});

test("equal risk goes to the PR that has waited longer; a low-risk flag beats a high score", () => {
  const d = copy();
  d.prs[3].risk.score = d.prs[4].risk.score = 50;
  assert.deepEqual(shapeReviews(d).queue.slice(1).map(key), ["acme/api#90", "acme/web#93"]);
  d.prs[2].low_risk = true; // the daemon decides low risk from config, not the score
  assert.equal(shapeReviews(d).fastLane.map(key).includes("acme/api#95"), true);
  assert.equal(riskLevel(d.prs[2]), "low");
});

test("findings split into must-fix, suggestion and noise; noise is kept", () => {
  const p = fixture.prs.find((x) => x.number === 95);
  const f = splitFindings(p);
  assert.deepEqual([f.mustFix.length, f.suggestions.length, f.noise.length], [3, 1, 4]);
  assert.equal(f.mustFix.length + f.suggestions.length + f.noise.length, p.findings.length);
  assert.equal(findingsTally(p), "3 must-fix");
  assert.equal(findingsTally(fixture.prs.find((x) => x.number === 90)), "4 suggestions");
  assert.equal(findingsTally(fixture.prs.find((x) => x.number === 88)), "no findings");
});

test("risk levels", () => {
  assert.deepEqual(fixture.prs.map(riskLevel), ["low", "low", "high", "med", "med"]);
});

test("an empty queue shapes to nothing and is valid", () => {
  const d = { ...copy(), prs: [] };
  assert.deepEqual(validateReviews(d), []);
  const s = shapeReviews(d);
  assert.deepEqual([s.fastLane, s.queue, s.all], [[], [], []]);
  assert.equal(reviewCount(d, 9), 0);
});

test("a missing reviews.json is not an error; a broken one says why", () => {
  assert.deepEqual(parseReviews(null), { doc: null, error: null, missing: true });
  assert.equal(shapeReviews(null).all.length, 0);
  assert.equal(reviewCount(null, 3), 3, "the sidebar falls back to status.json's count");
  assert.match(parseReviews("{").error, /^reviews\.json: /);
  assert.match(parseReviews("{}").error, /version/);
  assert.equal(parseReviews(JSON.stringify(fixture)).doc.prs.length, 5);
  assert.equal(reviewCount(fixture, 0), 5);
});

test("approve is for a low-risk PR with passing checks", () => {
  const [low, , high] = fixture.prs;
  assert.deepEqual(approveAsk(low).args, ["review", "approve", "acme/api#88"]);
  assert.match(approveAsk(high).error, /isn't low risk/);
  const failing = structuredClone(low);
  failing.checks[0].status = "fail";
  assert.match(approveAsk(failing).error, /failing checks/);
  assert.match(approveAsk(undefined).error, /No PR/);
});

test("labels and ages", () => {
  assert.equal(label(fixture.prs[3]), "web#93");
  const now = Date.parse("2026-11-21T10:00:00Z");
  assert.equal(age("2026-11-21T09:30:00Z", now), "30m");
  assert.equal(age("2026-11-21T07:00:00Z", now), "3h");
  assert.equal(age("2026-11-19T12:00:00Z", now), "2d");
});

test("the Reviews keys: a approves, o and s open on GitHub, h shows noise", () => {
  const k = (key) => keyAction({ key, modifiers: {} });
  assert.equal(k("a").kind, "approve");
  assert.equal(k("o").kind, "github");
  assert.equal(k("s").kind, "github");
  assert.equal(k("h").kind, "noise");
  assert.equal(k("j").delta, 1);
});

test("a reviewer's file becomes findings, a verdict, a story and a cost; a bad one is refused", () => {
  const good = { verdict: "request-changes", summary: "Double charge.", evidence: "verified", cost: { tokens: 90000, usd: 1.2 },
    findings: [{ severity: "blocker", text: "no idempotency key", file: "retry.ts", line: 42, evidence: "not reproduced", vote: "split", preexisting: false }, { severity: "nit", text: "tries" }],
    story: [{ title: "retry.ts", tier: "read", why: "the core change" }] };
  const { out, error } = parseOutcome(JSON.stringify(good));
  assert.equal(error, undefined);
  assert.deepEqual(out.findings.map((f) => f.kind), ["must-fix", "noise"]);
  const d = copy();
  Object.assign(d.prs[0], out);
  assert.deepEqual(validateReviews(d), []);
  assert.match(parseOutcome(JSON.stringify({ ...good, verdict: "ship it" })).error, /verdict/);
  assert.match(parseOutcome(JSON.stringify({ ...good, findings: [{ severity: "huge", text: "x" }] })).error, /findings\[0\]/);
});

import { reviewTab, verdictText } from "../lib/reviews.js";
test("a review's tabs read from the PR: findings with votes, story, checks, and honest empty tabs", () => {
  const p = copy().prs[0];
  p.verdict = "request-changes";
  p.story = [{ title: "Core change", tier: "read", why: "PR body" }];
  p.findings = [{ kind: "must-fix", severity: "blocker", text: "breaks", file: "a.js", line: 3, evidence: "not reproduced", vote: "split", preexisting: false }, { kind: "noise", severity: "nit", text: "n" }];
  assert.equal(verdictText(p), "Request changes");
  const f = reviewTab(p, "1");
  assert.match(f, /blocker.*a\.js:3`? breaks/); assert.match(f, /split ✓✗/); assert.match(f, /new/); assert.match(f, /1 nit hidden/);
  assert.match(reviewTab(p, "1", true), /\*\*nit\*\* n/);
  assert.match(reviewTab(p, "2"), /\*\*read\*\* Core change: PR body/);
  assert.match(reviewTab(p, "3"), /Evidence|evidence/);
  assert.match(reviewTab(p, "5"), /First round/);
});

test("a budget is checked, and a PR that doesn't fit reads '⚠ may not fit' with by how much and against what", () => {
  const doc = copy();
  const p = doc.prs.find((x) => x.number === 95);
  assert.equal(fitText(p), "⚠ may not fit: 31k over the 5-hour window");
  assert.equal(fitText(doc.prs.find((x) => x.number === 88)), null);
  assert.equal(fitText({ ...p, budget: undefined }), null);
  p.budget.fits = "no";
  assert.match(validateReviews(doc)[0], /budget/);
});

test("start review: runs when it fits; may-not-fit offers anyway, story only and wait", () => {
  const p = { ...structuredClone(fixture.prs[0]), ticket: null, budget: undefined };
  assert.deepEqual(startAsk(p).args, ["review", "run", "acme/api#88"]);
  assert.match(startAsk(p, "wait").error, /fits/);
  const tight = { ...p, budget: { used: 9, limit: 10, estimate: 5, fits: false, short_by: 4, over: "the 5h window" } };
  assert.deepEqual(startAsk(tight).args, ["review", "run", "acme/api#88", "--anyway"]);
  assert.deepEqual(startAsk(tight, "story").args, ["review", "run", "acme/api#88", "--story-only", "--anyway"]);
  assert.equal(startAsk(tight, "wait").wait, true);
  assert.equal(startAsk(tight, "wait").args, undefined);
  assert.match(startAsk({ ...p, ticket: 10080 }).error, /already started/);
  assert.match(startAsk(undefined).error, /No PR/);
});
