import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { fakeFor } from "./fake-gpui.mjs";

const FAKE = pathToFileURL("tests/fake-gpui.mjs").href;
const LIB = pathToFileURL("lib/").href;
const EMPTY = `data:text/javascript,${encodeURIComponent("export default null;")}`;
registerHooks({
  resolve(spec, ctx, next) {
    if (fakeFor(spec)) return { url: fakeFor(spec), shortCircuit: true };
    if (spec === "./sample.js" || spec === "./sample-reviews.js" || spec === "./sample-prs.js" || spec === "./lib/cli.js") return { url: EMPTY, shortCircuit: true };
    if (spec.startsWith("./lib/") && ctx.parentURL?.includes("/mods/")) return next(new URL(spec.slice(6), LIB).href, ctx);
    return next(spec, ctx);
  },
});
const { fake, cx } = await import(FAKE);
// Every string anywhere under an element (the fake keeps children on node.kids).
const text = (el) => (typeof el !== "object" ? String(el) : (el.node ?? el).kids.map(text).join(" "));
const { default: FactoryViewers } = await import("../mods/factory-viewers/main.js");
const { describe } = await import("../lib/viewers.js");

// One end-to-end check: each viewer's document renders its content under V2_UI, and nothing without it.
test("each viewer draws its file; V2_UI off draws nothing", () => {
  const v = new FactoryViewers();
  v.shown = "/r/docs/a.md";
  const show = (path, body) => { v.shown = path; v.doc = describe(path, body); v.editor = {}; return text(v.render(cx)); };
  fake.status = { ui: { v2: false } };
  assert.equal(text(v.render(cx)), "");
  fake.status = { ui: { v2: true } };
  const md = show("/r/docs/a.md", "# Title\n## Part\nsee [b](b.md)");
  assert.match(md, /Contents/); assert.match(md, /Part/); assert.match(md, /b\.md/);
  assert.match(show("/r/a.json", '{"name":"x","list":[1]}'), /name/);
  assert.match(show("/r/a.csv", "h1,h2\nv1,v2"), /h1.*v2|h1/s);
  assert.match(show("/r/a.bin", "a\0b"), /Binary file/);
  assert.match(show("/r/big.txt", "x".repeat(1024 * 1024 + 1)), /Larger than 1 MB/);
});
