import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { fakeFor } from "./fake-gpui.mjs";

// Runs the Scripts page's real render() on each tab (tests/fake-gpui.mjs stands in for Herdr).
const FAKE = pathToFileURL("tests/fake-gpui.mjs").href;
const LIB = pathToFileURL("lib/").href;
const EMPTY = `data:text/javascript,${encodeURIComponent("export default null;")}`;
registerHooks({
  resolve(spec, ctx, next) {
    if (fakeFor(spec)) return { url: fakeFor(spec), shortCircuit: true };
    if (["./sample.js", "./sample-reviews.js", "./sample-prs.js", "./lib/sample-scripts.js"].includes(spec)) return { url: EMPTY, shortCircuit: true };
    if (spec.startsWith("./lib/") && ctx.parentURL?.includes("/mods/")) return next(new URL(spec.slice(6), LIB).href, ctx);
    return next(spec, ctx);
  },
});

const { cx } = await import(FAKE);
const { default: FactoryScripts } = await import("../mods/factory-scripts/main.js");
const doc = JSON.parse(readFileSync("fixtures/acme-api/scripts.json", "utf8"));
const words = (el) => (typeof el === "object" ? (el.node ?? el).kids.map(words).join(" ") : String(el));

test("every tab and sub-tab renders from the sample scripts.json", () => {
  const view = new FactoryScripts();
  view.init({}, cx);
  assert.match(words(view.render()), /Loading|No scripts.json/);
  view.doc = doc;
  const seen = {};
  for (const tab of ["Library", "Candidates", "Decisions", "Scripter"]) { view.tab = tab; seen[tab] = words(view.render()); }
  assert.match(seen.Library, /scripts in use.*calls saved/s);
  assert.match(seen.Library, /Scripts budget . today 412k of 2M in/);
  assert.match(seen.Library, /ticket-context.*On trial.*Archived/s);
  assert.match(seen.Library, /5 calls . 1/);
  assert.match(seen.Candidates, /Ask learner for a spec/);
  assert.match(seen.Decisions, /Open Overwatch/);
  assert.match(seen.Scripter, /Every token it spends is script cost/);
  for (const [status, want] of [["running", /running.*worktree-state.*129k tokens/s], ["queued", /queued.*Run now.*Cancel/s], ["held", /held.*budget\.scripts has nothing left/s], ["failed", /failed: the script printed more than it replaced/], ["done", /done.*wrote ticket-context/s]]) assert.match(seen.Scripter, want, status);
  assert.match(seen.Library, /Scripter 3 /);
  view.tab = "Library";
  for (const sub of ["Source", "Runs"]) { view.sub = sub; seen[sub] = words(view.render()); }
  assert.match(seen.Source, /factory-script/);
  assert.match(seen.Runs, /exit 1/);
  // Every script's Overview, whatever its state: a trial script's bars have no runs on some days.
  for (const s of doc.scripts) { view.sel = `${s.scope}/${s.name}`; view.sub = "Overview"; const w = words(view.render()); assert.match(w, new RegExp(s.name)); assert.match(w, /Function/); assert.match(w, /Cost/); assert.match(w, s.params === null ? /No params or output/ : /->/); assert.match(w, s.cost.total_tokens ? /Built for/ : /No scripter job/); }
  view.sel = "global/ticket-context";
  assert.match(words(view.render()), /Pays back after ≈7 runs/);
  view.tab = "Scripter";
  view.doc = { ...doc, jobs: [] };
  assert.match(words(view.render()), /no jobs/);
  view.doc = doc;
  view.tab = "Library";
  view.sel = "repo/lint-explain";
  view.sub = "Overview";
  assert.match(words(view.render()), /Restore/);
});
