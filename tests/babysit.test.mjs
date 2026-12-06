import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateStatus } from "../lib/status.js";
import { bsState, roundRows, verdictClass, watchLine } from "../lib/babysit.js";

const status = JSON.parse(readFileSync(new URL("../fixtures/acme-api/status.json", import.meta.url)));
const t409 = () => structuredClone(status.tickets.find((t) => t.id === 409));
const c = (o) => ({ id: 1, author: "dana", body: "x", verdict: null, state: "judging", ...o });
const withRound = (comments, o = {}) => ({ ...t409(), round: { n: 1, started_at: "2026-11-21T09:00:00Z", closed_at: null, comments, away_pushbacks: 0, ...o } });

test("the sample passes the contract with a round on #409", () => {
  assert.deepEqual(validateStatus(status), []);
  assert.equal(t409().round.comments.length, 3);
});

test("the contract rejects a bad verdict, state and decider in a round", () => {
  const s = structuredClone(status);
  const r = s.tickets.find((t) => t.id === 409).round;
  r.comments[0].verdict = "maybe"; r.comments[1].state = "done"; r.comments[2].decided_by = "robot"; r.away_pushbacks = -1;
  const errs = validateStatus(s);
  assert.equal(errs.filter((e) => /round/.test(e)).length, 4);
});

test("verdictClass maps the daemon's words to the page's classes", () => {
  assert.deepEqual(["fix", "pushback", "escalate", null, "x"].map(verdictClass), ["fix", "push", "esc", "", ""]);
});

test("watchLine reads the watched PR, and says nothing it does not know", () => {
  const now = Date.parse("2026-11-21T10:03:00Z");
  assert.equal(watchLine(t409(), now), "PR #511 · checked 5m ago");
  const t = t409(); t.pr.ci = "fail"; t.pr.ci_fail = "lint";
  assert.match(watchLine(t, now), /CI red: lint/);
  t.pr.checked_at = null;
  assert.match(watchLine(t, now), /not checked yet/);
  assert.equal(watchLine({ ...t409(), pr: { ...t409().pr, state: "merged" } }), null);
  assert.equal(watchLine({ id: 1, pr: null }), null);
});

test("roundRows gives each comment its place, verdict class, decider and status", () => {
  const rows = roundRows(t409());
  assert.deepEqual(rows.map((r) => [r.id, r.where, r.cls, r.by, r.status]), [
    [1, "package.json:14", "fix", "babysitter", "fixed a1b2c3d"],
    [2, "package-lock.json", "fix", "babysitter", "fixed e4f5a6b"],
    [3, "README.md:3", "push", "babysitter", "replied"],
  ]);
  assert.equal(rows[0].command, "factory label 409 C1", "the correction goes through factory label");
  assert.deepEqual(roundRows({ id: 1 }), []);
  const j = roundRows(withRound([c({ suggested: "fix" })]))[0];
  assert.deepEqual([j.word, j.cls, j.by], ["fix?", "fix", null]);
});

test("bsState: watch, round, ask, away, or null", () => {
  assert.equal(bsState(t409()), "watch"); // a closed round, nothing away
  assert.equal(bsState(withRound([c({ state: "fixing", verdict: "fix" })])), "round");
  assert.equal(bsState(withRound([c({ state: "fixing", verdict: "fix" }), c({ id: 2, verdict: "escalate", state: "needs-you" })])), "ask");
  assert.equal(bsState({ ...withRound([c({ verdict: "pushback", state: "replied" })], { closed_at: "2026-11-21T09:30:00Z", away_pushbacks: 1 }) }), "away");
  assert.equal(bsState({ ...t409(), state: "merged" }), null);
  assert.equal(bsState({ id: 5, state: "running", pr: null }), null);
});
