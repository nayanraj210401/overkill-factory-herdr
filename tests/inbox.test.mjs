import { test } from "node:test";
import assert from "node:assert/strict";
import { shapeInbox, cliArgs, sendBackNote } from "../lib/inbox.js";

const pr = (n, o = {}) => ({ repo: "a/b", number: n, title: `pr ${n}`, url: "u", draft: false, ci: "pass", ci_fail: null, review: null, additions: 1, deletions: 1, files: 1, labels: [], ticket: null, updated_at: `2026-11-0${n}T00:00:00Z`, ...o });
const t = (id, state, o = {}) => ({ id, title: `t${id}`, state, pr: null, updated_at: "2026-11-01T00:00:00Z", ...o });
const s = {
  tickets: [t(1, "ready", { pr: {} }), t(2, "ready", { pr: {} }), t(3, "running", { pr: {} }), t(4, "running"), t(5, "merged")],
  prs: [pr(1, { ticket: 1 }), pr(2, { ticket: 2, ci: "fail", ci_fail: "tests, lint" }), pr(3, { ticket: 3 }), pr(6), pr(7, { ci: "fail" }), pr(8, { draft: true })],
  issues: [{ repo: "a/b", number: 9, title: "i9", url: "u", labels: [], ticket: null, updated_at: "2026-11-01T00:00:00Z" }, { repo: "a/b", number: 10, title: "i10", url: "u", labels: [], ticket: 4 }],
};
const reviews = { prs: [{ repo: "a/b", number: 88, title: "r88", url: "u", additions: 2, deletions: 1, requested_at: "2026-11-02T00:00:00Z", checks: [], verdict: null }] };
const by = (r) => Object.fromEntries(r.buckets.map((b) => [b.key, b.rows.map((x) => x.id)]));

test("PRs and issues land in the five buckets; a ticket not ready is still the factory's work", () => {
  assert.deepEqual(by(shapeInbox(s, reviews)), {
    merge: ["pr:a/b#6", "pr:a/b#1"],
    fix: ["pr:a/b#7", "pr:a/b#2"],
    review: ["review:a/b#88"],
    work: ["pr:a/b#8", "pr:a/b#3", "ticket:4"],
    backlog: ["issue:a/b#9"],
  });
});

test("row actions: factory PRs merge or send back with an auto note; hand-made PRs only open", () => {
  const all = Object.fromEntries(shapeInbox(s, reviews).all.map((r) => [r.id, r]));
  assert.deepEqual(cliArgs(all["pr:a/b#1"]), ["merge", "1"]);
  assert.deepEqual(cliArgs(all["pr:a/b#2"]), ["send-back", "2", "CI failing: tests, lint"]);
  assert.equal(all["pr:a/b#6"].action.kind, "open-pr");
  assert.equal(cliArgs(all["pr:a/b#7"]), null);
  assert.deepEqual(cliArgs(all["review:a/b#88"]), ["review", "run", "a/b#88"]);
  assert.deepEqual(cliArgs(all["issue:a/b#9"]), ["new", "#9"]);
  assert.equal(all["ticket:4"].action.kind, "open-ticket");
  assert.equal(sendBackNote({ ci: "pass" }), "Changes requested on the PR");
});

test("search filters by title or number", () => {
  assert.deepEqual(shapeInbox(s, reviews, "#88").all.map((r) => r.id), ["review:a/b#88"]);
  assert.equal(shapeInbox(s, reviews, "zzz").all.length, 0);
});

// Drawn: buckets with rows; merge asks twice before it runs the CLI.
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
const { fake, cx, layoutWidths, find, text } = await import(FAKE);
const { default: FactoryInbox } = await import("../mods/factory-inbox/main.js");
const ids = (root, re) => find(root, (n) => re.test(n.calls.id?.[0] ?? "")).map(({ n }) => n.calls.id[0]);
const click = (root, id) => find(root, (n) => n.calls.id?.[0] === id)[0].n.calls.on_click[0]({}, { notify() {}, stop_propagation() {}, timer: { after() {} }, spawn() {} });

test("page: five buckets, rows, and the merge button asks twice", () => {
  fake.status = { ...s, source: "sample", factory: { name: "x" } };
  const v = new FactoryInbox();
  v.init({}, cx);
  v.reviews = reviews;
  const draw = () => layoutWidths(v.render(), 1200);
  assert.deepEqual(ids(draw(), /^bucket-/), ["merge", "fix", "review", "work", "backlog"].map((k) => `bucket-${k}`));
  assert.equal(ids(draw(), /^row-/).length, 9);
  assert.ok(find(draw(), (n) => text(n) === "Squash and merge").length > 0);
  click(draw(), "act-pr:a/b#1");
  assert.equal(v.arm, "pr:a/b#1");
  assert.ok(find(draw(), (n) => text(n) === "Confirm merge").length > 0);
});
