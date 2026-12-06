import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stageOrder, stageNotes, validateBlueprints, draftView, draftsFor, endStep, hasPrStep, laneRows, laneStates } from "../lib/blueprints.js";

const doc = JSON.parse(readFileSync(new URL("../fixtures/acme-api/blueprints.json", import.meta.url), "utf8"));
const feature = doc.blueprints.find((b) => b.name === "feature");

test("the sample blueprints.json keeps the contract", () => {
  assert.deepEqual(validateBlueprints(doc), []);
  assert.deepEqual(validateBlueprints({ days: 7, blueprints: [{ name: "x", stages: [{ id: "a" }] }] }), ["blueprints[0].stages[0]: needs {id, runs, next}"]);
  assert.deepEqual(validateBlueprints(null), ["needs {days, blueprints: []}"]);
});

test("stages follow each first next from the start; skipped ones come after", () => {
  assert.deepEqual(stageOrder(feature).map((s) => [s.id, s.onPath, s.who]), [
    ["spec", true, "spec-writer agent"], ["plan", true, "planner agent"], ["implement", true, "builder agent"], ["verify", true, "check: evidence"],
    ["holdout", true, "checker agent"], ["review", true, "reviewer agent"], ["pr", true, "pr-writer agent"], ["merge", true, "you"],
  ]);
  const skip = { start: "a", stages: [{ id: "a", next: ["c"], runs: 0 }, { id: "b", next: ["c"], runs: 0 }, { id: "c", next: ["end"], runs: 0 }] };
  assert.deepEqual(stageOrder(skip).map((s) => [s.id, s.onPath]), [["a", true], ["c", true], ["b", false]]);
});

test("notes say what the boxes can't: choices, failure routes, gates, verdicts", () => {
  const notes = stageNotes(feature);
  assert.ok(notes.includes("spec can go to plan or implement; the foreman agent picks."));
  assert.ok(notes.includes("review fails back to implement."));
  assert.ok(notes.includes("holdout must end with a holdout verdict."));
  assert.ok(notes.includes("merge waits for you."));
});

test("a draft is set against the current blueprint: stages marked added, changed or same, dropped ones listed", () => {
  const draft = { name: "feature", ticket: 12, title: "Skip holdout", start: "spec", orchestrator: "foreman", error: null,
    stages: feature.stages.filter((s) => s.id !== "holdout").map((s) => (s.id === "verify" ? { ...s, next: ["review"] } : s)).concat([{ id: "docs", agent: "writer", next: ["end"], runs: 0 }]) };
  const v = draftView(feature, draft);
  assert.deepEqual(v.removed.map((s) => s.id), ["holdout"]);
  assert.equal(v.summary, "1 added, 1 removed, 1 changed");
  const mark = Object.fromEntries(v.stages.map((s) => [s.id, s.change]));
  assert.deepEqual([mark.docs, mark.verify, mark.spec], ["added", "changed", "same"]);
  assert.equal(v.stages.find((s) => s.id === "docs").onPath, false); // nothing leads to it
  assert.equal(v.isNew, false);
});

test("a draft of a blueprint that doesn't exist yet is all new; a broken draft shows its error and no stages", () => {
  const fresh = draftView(null, { name: "db", ticket: 3, start: "a", stages: [{ id: "a", next: ["end"], runs: 0 }] });
  assert.deepEqual([fresh.isNew, fresh.summary, fresh.stages[0].change], [true, "a new blueprint", "added"]);
  const broken = draftView(feature, { name: "feature", ticket: 3, error: "stages.a.next: no stage \"x\"", stages: [] });
  assert.deepEqual([broken.error, broken.stages.length], ["stages.a.next: no stage \"x\"", 0]);
});

test("the page takes the drafts for the picked blueprint, and validateBlueprints checks their shape", () => {
  const d = { name: "feature", ticket: 1, start: "spec", stages: [{ id: "spec", next: ["end"], runs: 0 }] };
  const withDrafts = { ...doc, drafts: [d, { ...d, name: "chore" }] };
  assert.deepEqual(validateBlueprints(withDrafts), []);
  assert.equal(draftsFor(withDrafts, "feature").length, 1);
  assert.equal(draftsFor(doc, "feature").length, 0); // an older blueprints.json has no drafts
  assert.deepEqual(validateBlueprints({ ...doc, drafts: [{ name: "x" }] }), ["drafts[0]: needs {name, ticket, stages}"]);
});

test("a stage names its shared step; a draft that swaps the step is a change", () => {
  assert.equal(feature.stages.find((s) => s.id === "spec").step, "write-spec");
  assert.deepEqual(validateBlueprints({ days: 7, blueprints: [{ name: "x", stages: [{ id: "a", runs: 0, next: [], step: 3 }] }] }), ["blueprints[0].stages[0].step: needs text or null"]);
  const draft = { ...feature, ticket: 4, stages: feature.stages.map((s) => (s.id === "spec" ? { ...s, step: "write-spec-lite" } : s)) };
  assert.equal(draftView(feature, draft).stages.find((s) => s.id === "spec").change, "changed");
});

const st = (id, extra = {}) => ({ id, runs: 0, next: [], ...extra });
const fan = { start: "build", stages: [st("build", { next: ["checks"] }), st("checks", { parallel: ["tests", "review"], next: ["publish"] }),
  st("tests", { check: "tests" }), st("review", { agent: "reviewer" }), st("publish", { gate: "human", label: "Publish v1.8.0", irreversible: true, next: ["end"] })] };

test("label and irreversible: the contract takes text and true/false, and refuses the wrong type", () => {
  assert.deepEqual(validateBlueprints({ days: 7, blueprints: [{ name: "x", stages: [st("a", { label: "Go", irreversible: true }), st("b", { label: null, irreversible: false })] }] }), []);
  assert.deepEqual(validateBlueprints({ days: 7, blueprints: [{ name: "x", stages: [st("a", { label: 3, irreversible: "yes" })] }] }),
    ["blueprints[0].stages[0].label: needs text or null", "blueprints[0].stages[0].irreversible: needs true or false"]);
});

test("end step: the last human-gated stage on the path, else the last stage; never a branch", () => {
  assert.equal(endStep(fan).id, "publish");
  assert.equal(endStep(fan).label, "Publish v1.8.0");
  assert.equal(endStep({ start: "a", stages: [st("a", { next: ["b"] }), st("b", { gate: "human", next: ["c"] }), st("c", { next: ["end"] })] }).id, "b");
  assert.equal(endStep({ start: "a", stages: [st("a", { next: ["b"] }), st("b", { next: ["end"] })] }).id, "b");
  assert.equal(endStep({ start: "a", stages: [] }), null);
  assert.equal(endStep(feature).id, feature.stages.find((s) => s.gate === "human")?.id ?? stageOrder(feature).filter((s) => s.onPath && !s.branchOf).at(-1).id);
});

test("hasPrStep: a stage or shared step called pr", () => {
  assert.equal(hasPrStep(fan), false);
  assert.equal(hasPrStep({ stages: [st("open", { step: "pr" })] }), true);
  assert.equal(hasPrStep(feature), true);
});

test("laneRows draws a group with a lane per branch, using the blueprint's own stage names", () => {
  const rows = laneRows(fan);
  assert.deepEqual(rows.map((r) => r.name), ["build", "checks", "publish"]);
  assert.deepEqual(rows[1].branches.map((b) => [b.name, b.who]), [["tests", "check: tests"], ["review", "reviewer agent"]]);
  assert.equal(rows[0].branches, null);
  assert.deepEqual([rows[2].label, rows[2].irreversible], ["Publish v1.8.0", true]);
});

test("laneStates: before the group done, the group's branches now while the ticket is in one, after it next", () => {
  const at = (id, running) => laneStates(laneRows(fan), id, running);
  assert.deepEqual(at("tests").map((r) => r.state), ["done", "now", "next"]);
  assert.deepEqual(at("tests", ["tests"])[1].branches.map((b) => b.state), ["now", "done"]);
  assert.deepEqual(at("checks")[1].branches.map((b) => b.state), ["now", "now"]);
  assert.deepEqual(at("publish").map((r) => r.state), ["done", "done", "now"]);
  assert.deepEqual(at("build").map((r) => r.state), ["now", "next", "next"]);
  assert.deepEqual(at(null).map((r) => r.state), ["next", "next", "next"]);
});
