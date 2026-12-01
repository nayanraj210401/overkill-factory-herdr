// #10058: the list + detail row on the PR and Issues pages must not inherit h_flex's vertical
// centering (that left a ~350px gap under the filter chips). The fake has no vertical layout, so
// this asserts the row that holds the list is top-aligned/stretched and starts right after the chips.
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
    if (/^\.\/(sample|sample-reviews|sample-prs)\.js$/.test(spec) || spec === "./lib/cli.js") return { url: EMPTY, shortCircuit: true };
    if (spec.startsWith("./lib/") && ctx.parentURL?.includes("/mods/")) return next(new URL(spec.slice(6), LIB).href, ctx);
    return next(spec, ctx);
  },
});
const { cx, find } = await import(FAKE);
const { default: FactoryPrs } = await import("../mods/factory-prs/main.js");
const { default: FactoryIssues } = await import("../mods/factory-issues/main.js");

const pr = { repo: "a/b", number: 7, title: "T", url: "u", author: "me", updated_at: "2026-11-29T10:00:00Z", head: "factory/1-x", files: 1, additions: 1, deletions: 0, ci: "none", review: null, state: "open", labels: [], closes: [] };
const issue = { repo: "a/api", number: 4, title: "I", url: "u", labels: [], assignees: [], updated_at: "2026-11-29T10:00:00Z", ticket: null };

function check(page, listId) {
  const root = page.render();
  const [{ n: list, path }] = find(root, (n) => n.calls.id?.[0] === listId);
  const row = path[path.length - 1];
  assert.ok("flex_1" in row.calls && "min_h_0" in row.calls, "row fills the leftover height");
  assert.ok("items_start" in row.calls || "items_stretch" in row.calls, "row is top-aligned or stretched, not centered");
  const col = path[path.length - 2];
  assert.equal(col.kids.map((k) => k.node ?? k).indexOf(row), col.kids.length - 1, "the row is the last child, directly under the chips");
  assert.ok("overflow_y_scroll" in list.calls, "the list scrolls inside");
}

test("PR page: list/detail row is top-aligned right under the chips", () => {
  const v = new FactoryPrs();
  v.init({}, cx);
  v.res = { doc: { prs: [pr] }, error: null };
  check(v, "pr-list");
});

test("Issues page: list/detail row is top-aligned right under the chips", () => {
  const v = new FactoryIssues();
  v.init({}, cx);
  v.rows = [issue];
  check(v, "issue-list");
});
