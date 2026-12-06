import test from "node:test";
import assert from "node:assert/strict";
import { bullets, gateAnswers, briefModel, actorOf, eventLog, whoTone, ruleRows, plus, minus } from "../lib/panelticket.js";

const T = { id: 412, state: "running", title: "x", events: [] };
test("bullets reads checkboxes", () => {
  assert.deepEqual(bullets("- [x] a\n- [ ] b\n- none"), [{ text: "a", marked: true }, { text: "b", marked: false }]);
});
test("gateAnswers reads the question arrow", () => {
  const g = gateAnswers("# Questions\n\n**Grooming · answered by you:** Per user? → *Per user.*\n\n# Decisions made for you\n\n- Window is 60 s.");
  assert.equal(g.answered[0].ask, "Per user?");
  assert.equal(g.answered[0].answer, "Per user.");
  assert.deepEqual(g.decided, ["Window is 60 s."]);
});
test("briefModel builds the doc, refs and pick", () => {
  const files = { "INTENT.md": "# Intent\n\n## Goal\n\nStop abuse.\n\n## Done when\n\n- [x] one\n- two\n\n## Out of scope\n\nIP bans." };
  const b = briefModel(T, files, "o/r", []);
  assert.equal(b.doc.goal, "Stop abuse.");
  assert.deepEqual(b.doc.doneWhen.map((x) => x.ok), [true, false]);
  assert.equal(b.doc.outOfScope, "IP bans.");
  assert.deepEqual(b.refs.map((r) => r.file), ["INTENT.md"]);
  assert.equal(b.empty, false);
  assert.equal(briefModel({ ...T, state: "ready" }, files, "o/r").doc.doneWhen.every((x) => x.ok), true);
});
test("briefModel with nothing is empty", () => {
  const b = briefModel({ ...T, id: 20000 }, {}, null, []);
  assert.equal(b.empty, true);
  assert.equal(b.doc.file, null);
});
test("actors", () => {
  assert.equal(actorOf({ kind: "groomed" }), "triage");
  assert.equal(actorOf({ kind: "lead-wake" }), "lead");
  assert.equal(actorOf({ kind: "stage", who: "daemon" }), "daemon");
  assert.equal(actorOf({ kind: "stage" }), "agent");
  assert.equal(whoTone("learner"), "done");
  assert.equal(whoTone("zzz"), "muted");
});
test("eventLog is newest first", () => {
  const r = eventLog([{ kind: "a", text: "first", at: "2026-01-01T10:00:00Z" }, { kind: "ask", text: "second", at: "2026-01-01T11:00:00Z" }], Date.parse("2026-06-01"));
  assert.deepEqual(r.map((x) => x.text), ["second", "first"]);
  assert.equal(r[0].who, "you");
});
test("ruleRows pairs and counts", () => {
  const r = ruleRows([{ rule: "a", result: "pass" }, { rule: "b", result: "fail" }, { rule: "c", result: "pending" }]);
  assert.equal(r.rows.length, 2);
  assert.equal(r.pass, 1);
  assert.equal(r.rows[0][1].mark, "✕");
  assert.equal(plus(0) + minus(0), "");
  assert.equal(minus(2), "−2");
});
