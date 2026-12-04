import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { fakeFor } from "./fake-gpui.mjs";

// Runs the Metrics page's real render() with the All factories toggle on, over two copies of
// the sample, on every tab (tests/fake-gpui.mjs stands in for Herdr).
const FAKE = pathToFileURL("tests/fake-gpui.mjs").href;
const LIB = pathToFileURL("lib/").href;
const EMPTY = `data:text/javascript,${encodeURIComponent("export default null;")}`;
registerHooks({
  resolve(spec, ctx, next) {
    if (fakeFor(spec)) return { url: fakeFor(spec), shortCircuit: true };
    if (spec === "./sample.js" || spec === "./sample-reviews.js" || spec === "./sample-prs.js") return { url: EMPTY, shortCircuit: true };
    if (spec.startsWith("./lib/") && ctx.parentURL?.includes("/mods/")) return next(new URL(spec.slice(6), LIB).href, ctx);
    return next(spec, ctx);
  },
});

const { cx, fake } = await import(FAKE);
const { default: FactoryMetrics } = await import("../mods/factory-metrics/main.js");
const { combineMetrics } = await import("../lib/combine.js");

const doc = JSON.parse(readFileSync("fixtures/acme-api/metrics.json", "utf8"));
const bench = JSON.parse(readFileSync("fixtures/acme-api/benchmarks.json", "utf8"));
const words = (el) => (typeof el === "object" ? (el.node ?? el).kids.map(words).join(" ") : String(el));

test("every tab renders combined, labelled per factory where it can't combine", () => {
  const view = new FactoryMetrics();
  view.init({}, cx);
  const factories = [{ name: "acme", dir: "/h/acme", doc, error: null, bench, benchError: null }, { name: "shop", dir: "/h/shop", doc, error: null, bench: null, benchError: null },
    { name: "new", dir: "/h/new", doc: null, error: "no metrics.json yet", bench: null, benchError: null }];
  view.all = { factories, doc: combineMetrics(factories.filter((f) => f.doc)), error: null };
  const seen = {};
  for (const tab of ["Throughput", "Cost", "Quality", "Reviews", "Learning", "Benchmarks"]) { view.tab = tab; seen[tab] = words(view.render()); }
  assert.match(seen.Throughput, /All factories \(3\)/);
  assert.match(seen.Throughput, /per factory/);
  assert.match(seen.Throughput, /Left out: new: no metrics.json yet/);
  assert.match(seen.Throughput, /acme · 10 merged/);
  assert.match(seen.Cost, /Summed over every factory/);
  assert.match(seen.Reviews, /per factory/);
  assert.match(seen.Learning, /acme.*shop/s);
  assert.match(seen.Benchmarks, /Babysitter agreement · acme/);
  assert.match(seen.Benchmarks, /shop · Benchmarks/);
});

test("the global agents' spend is counted once, as entries of their own, under All factories", () => {
  const g = (r) => ({ ...r, global_usd_per_day: [{ name: "overwatch", values: r.days.map(() => 1) }, { name: "learner", values: r.days.map(() => 0.5) }] });
  const withG = { ranges: Object.fromEntries(Object.entries(doc.ranges).map(([k, r]) => [k, g(r)])) };
  const both = combineMetrics([{ name: "acme", doc: withG }, { name: "shop", doc: withG }]).ranges["7"];
  assert.deepEqual(both.usd_by_agent_per_day.map((s) => s.name).filter((n) => n === "overwatch" || n === "learner").sort(), ["learner", "overwatch"]);
  assert.equal(both.usd_by_agent_per_day.find((s) => s.name === "overwatch").values[0], 1);
  assert.equal(both.usd_by_stage.find((s) => s.name === "overwatch").usd, 7);
  const plain = combineMetrics([{ name: "a", doc }, { name: "b", doc }]).ranges["7"];
  assert.equal(+(both.usd_per_day[0] - plain.usd_per_day[0]).toFixed(2), 1.5);
});

test("the Reviews tab on one factory shows the tiles and the minutes chart", () => {
  const view = new FactoryMetrics();
  view.init({}, cx);
  fake.root = "/h/acme";
  view.doc = doc;
  view.tab = "Reviews";
  const text = words(view.render());
  for (const w of ["Kept unchanged", "Pushed back", "Verdict agreement", "Cost per review", "Your review minutes per day"]) assert.match(text, new RegExp(w));
});
