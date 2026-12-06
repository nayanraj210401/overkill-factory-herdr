import { test } from "node:test";
import assert from "node:assert/strict";
import { blueprintRows, splitTime, rowState, triageNote } from "../lib/panelblueprint.js";
import { laneRows, laneStates } from "../lib/blueprints.js";

test("splitTime pulls the time out of a sub-line", () => {
  assert.deepEqual(splitTime("working · 4m"), { sub: "working", time: "4m" });
  assert.deepEqual(splitTime("4m · 2 rounds"), { sub: "2 rounds", time: "4m" });
  assert.deepEqual(splitTime(""), { sub: "", time: "" });
});

test("rowState follows the ticket's kind on the current row only", () => {
  assert.equal(rowState("now", "asks"), "ask");
  assert.equal(rowState("now", "parked"), "park");
  assert.equal(rowState("done", "asks"), "done");
  assert.equal(rowState("next", null), "todo");
});

test("triageNote reads the confidence from the groomed event", () => {
  assert.equal(triageNote({ events: [{ text: "groomed; runs the quick blueprint (92% sure)" }] }), "triage 92%");
  assert.equal(triageNote({ events: [] }), "");
});

test("a parallel group is a bracket with a card per branch, an after line, and the end step with its own name", () => {
  const lanes = laneStates(laneRows({ name: "x", stages: [
    { id: "plan", next: "impl" },
    { id: "impl", parallel: ["b1", "b2"], next: "merge" },
    { id: "b1", agent: "builder", branchOf: "impl" }, { id: "b2", agent: "builder", branchOf: "impl" },
    { id: "merge", gate: "human", label: "Merge PR" }] }), "b1");
  const strip = lanes.map((r) => ({ name: r.name, state: r.state, branches: r.branches, sub: r.state === "now" ? "working · 4m" : "" }));
  const { head, rows } = blueprintRows({ strip, lanes, kind: "working", ticket: { blueprint: "x", events: [] } });
  assert.equal(head.right, "x");
  assert.deepEqual(rows.map((r) => r.type), ["stage", "stage", "group", "after", "stage"]);
  const g = rows.find((r) => r.type === "group");
  assert.equal(g.label, "parallel · both must finish");
  assert.equal(g.subs.length, 2);
  assert.match(g.subs[0].sub, /builder agent/);
  const end = rows.at(-1);
  assert.equal(end.name, "Merge · Merge PR");
  assert.equal(end.state, "todo");
  assert.match(end.sub, /waits for you/);
});

test("without a blueprint the strip rows still draw as stages, asks and parks colour the current row", () => {
  const strip = [{ name: "Plan", state: "done", sub: "3m" }, { name: "Build", state: "now", sub: "asks you · 5m" }, { name: "Verify", state: "next", sub: "" }];
  const { rows } = blueprintRows({ strip, kind: "asks" });
  assert.deepEqual(rows.map((r) => r.state), ["done", "ask", "todo"]);
  assert.equal(rows[1].time, "5m");
  assert.equal(rows[1].sub, "asks you");
});
