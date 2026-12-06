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
  for (const tab of ["Library", "Candidates", "Decisions"]) { view.tab = tab; seen[tab] = words(view.render()); }
  assert.match(seen.Library, /scripts in use.*calls saved/s);
  assert.match(seen.Library, /Scripts budget . today 412k of 2M in/);
  assert.match(seen.Library, /ticket-context.*On trial.*Archived/s);
  assert.match(seen.Library, /5 calls . 1/);
  assert.match(seen.Candidates, /Ask learner for a spec/);
  assert.match(seen.Decisions, /Open Overwatch/);
  view.tab = "Library";
  for (const sub of ["Source", "Runs"]) { view.sub = sub; seen[sub] = words(view.render()); }
  assert.match(seen.Source, /factory-script/);
  assert.match(seen.Runs, /exit 1/);
  // Every script's Overview, whatever its state: a trial script's bars have no runs on some days.
  for (const s of doc.scripts) { view.sel = `${s.scope}/${s.name}`; view.sub = "Overview"; assert.match(words(view.render()), new RegExp(s.name)); }
  view.sel = "repo/lint-explain";
  view.sub = "Overview";
  assert.match(words(view.render()), /Restore/);
});
