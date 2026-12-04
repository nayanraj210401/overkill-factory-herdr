import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { fakeFor } from "./fake-gpui.mjs";
import { daemonSegment } from "../lib/model.js";

// factory-status's real render() against tests/fake-gpui.mjs: the daemon segment starts the strip.
const FAKE = pathToFileURL("tests/fake-gpui.mjs").href;
const LIB = pathToFileURL("lib/").href;
const EMPTY = `data:text/javascript,${encodeURIComponent("export default [];")}`;
registerHooks({
  resolve(spec, ctx, next) {
    if (fakeFor(spec)) return { url: fakeFor(spec), shortCircuit: true };
    if (spec === "./sample.js" || spec === "./sample-reviews.js" || spec === "./sample-prs.js" || spec === "./lib/cli.js") return { url: EMPTY, shortCircuit: true };
    if (spec.startsWith("./lib/") && ctx.parentURL?.includes("/mods/")) return next(new URL(spec.slice(6), LIB).href, ctx);
    return next(spec, ctx);
  },
});
const { fake, find, text } = await import(FAKE);
const { default: FactoryStatus } = await import("../mods/factory-status/main.js");

const status = JSON.parse(readFileSync("fixtures/acme-api/status.json", "utf8"));
const plan = { ...status.plan, source: "claude", window_5h: 0.42 };

test("daemonSegment: on shows the 5h reading, anything else is off", () => {
  assert.deepEqual(daemonSegment({ state: "running", pid: 7 }, plan), { on: true, text: "daemon on · 5h 42%" });
  assert.equal(daemonSegment({ state: "running" }, { source: "none" }).text, "daemon on · 5h –");
  for (const s of [undefined, null, { installed: false }, { installed: true, state: "not running" }]) {
    assert.deepEqual(daemonSegment(s, plan), { on: false, text: "daemon off" });
  }
});

function draw(daemon) {
  fake.status = { ...status, plan };
  const v = new FactoryStatus();
  v.daemon = daemon;
  const bar = v.render().node;
  const seg = find(bar, (n) => n.calls.id?.[0] === "daemon")[0].n;
  return { bar, seg, dot: seg.kids[0].node ?? seg.kids[0] };
}

test("the strip starts with a green daemon segment while the daemon runs", () => {
  const { bar, seg, dot } = draw({ installed: true, state: "running", pid: 7 });
  assert.equal(bar.kids[0].node ?? bar.kids[0], seg);
  assert.equal(text(seg), "daemon on · 5h 42%");
  assert.equal(dot.calls.bg[0], "color:done");
});

test("the segment reads daemon off with a grey dot when it is stopped, missing or unanswered", () => {
  for (const d of [undefined, null, { installed: true, state: "not running" }]) {
    const { seg, dot } = draw(d);
    assert.equal(text(seg), "daemon off");
    assert.equal(dot.calls.bg[0], "color:dim");
  }
});
