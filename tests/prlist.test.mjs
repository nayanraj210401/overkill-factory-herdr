import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { fakeFor } from "./fake-gpui.mjs";
import { validatePrs, parsePrs, shapePrs, matches, needsYou, badgeCount, key, timelineRows } from "../lib/prlist.js";

const fixture = JSON.parse(readFileSync(new URL("../fixtures/acme-api/prs.json", import.meta.url), "utf8"));
const nums = (r) => r.all.map((p) => p.number);

test("the fixture passes the contract; bad data is refused one line per problem", () => {
  assert.deepEqual(validatePrs(fixture), []);
  const d = structuredClone(fixture);
  d.prs[0].ci = "maybe";
  d.prs.push(d.prs[1]);
  const errors = validatePrs(d);
  assert.ok(errors.some((e) => /prs\[0\].ci/.test(e)) && errors.some((e) => /appears twice/.test(e)));
  assert.equal(parsePrs(null).missing, true);
  assert.match(parsePrs("{").error, /prs.json/);
});

test("the list groups Authored, Review requested, Others, newest update first inside each", () => {
  const r = shapePrs(fixture);
  assert.deepEqual(r.groups.map((g) => g.key), ["authored", "review", "other"]);
  assert.deepEqual(nums(r), [58, 55, 52, 49, 47, 44, 51]);
});

test("search matches title, number, author and label:; chips narrow together", () => {
  assert.deepEqual(nums(shapePrs(fixture, { q: "railway" })), [58]);
  assert.deepEqual(nums(shapePrs(fixture, { q: "#44" })), [44]);
  assert.deepEqual(nums(shapePrs(fixture, { q: "label:deps" })), [52]);
  assert.deepEqual(nums(shapePrs(fixture, { q: "deps" })).sort(), [51, 52]);
  assert.deepEqual(nums(shapePrs(fixture, { chips: ["CI failing"] })), [49]);
  assert.deepEqual(nums(shapePrs(fixture, { chips: ["Drafts"] })), [55]);
  assert.deepEqual(nums(shapePrs(fixture, { chips: ["Has ticket", "Needs you"] })), [58, 52, 49]);
  assert.deepEqual(nums(shapePrs(fixture, { chips: ["Drafts", "CI failing"] })), []);
});

test("sort: Size biggest first, Ticket highest ticket first with none last", () => {
  assert.deepEqual(nums(shapePrs(fixture, { sort: "Size" })).slice(0, 3), [49, 55, 58]);
  assert.deepEqual(nums(shapePrs(fixture, { sort: "Ticket" })).slice(0, 4), [58, 49, 55, 52]);
});

test("needs you: failing CI, review requested, ready to merge; the badge counts them", () => {
  const by = (n) => fixture.prs.find((p) => p.number === n);
  assert.deepEqual([58, 52, 49, 44].map((n) => needsYou(by(n))), [true, true, true, true]);
  assert.deepEqual([55, 47, 51].map((n) => needsYou(by(n))), [false, false, false]);
  assert.equal(badgeCount(fixture), 4);
  assert.equal(badgeCount(null), 0);
});

test("the timeline reads newest first", () => {
  const rows = timelineRows(fixture.prs[0], Date.parse("2026-11-21T10:00:00Z"));
  assert.equal(rows[0].age, "4m");
  assert.equal(rows.length, fixture.prs[0].timeline.length);
});

// Drawn: the page lists, opens a PR and switches tab; the menu shows the entry only with V2_UI on.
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
const { fake, cx, layoutWidths, find, text } = await import(FAKE);
import { fromStatus } from "../lib/prlist.js";
test("status.json's prs fold into page rows", () => {
  const [a, b] = fromStatus([
    { repo: "a/b", number: 1, title: "x", url: "https://g/1", author: null, draft: false, ci: "fail", ci_fail: "lint", review: "changes_requested", labels: [], ticket: 7, closes: [4], additions: 3, deletions: 1, files: 2, branch: "factory/7-x", updated_at: "2026-11-29T10:00:00Z" },
    { repo: "a/b", number: 2, title: "y", url: "https://g/2", author: "me", draft: true, ci: "none", review: null, labels: [], ticket: null, closes: [], additions: 0, deletions: 0, files: 0, branch: "y", updated_at: "2026-11-29T09:00:00Z" },
  ]);
  assert.deepEqual([a.state, a.ticket, a.head, a.body, needsYou(a), b.state, b.ci, needsYou(b)], ["open", 7, "factory/7-x", "Closes #4", true, "draft", "none", false]);
  assert.ok(a.timeline.some((e) => e.kind === "bad" && /lint/.test(e.text)));
  assert.deepEqual(validatePrs({ version: 1, prs: fromStatus([]) }), []);
});

const { default: FactoryPrs } = await import("../mods/factory-prs/main.js");
const { default: FactoryMenu } = await import("../mods/factory-menu/main.js");
const ids = (root, re) => find(root, (n) => re.test(n.calls.id?.[0] ?? "")).map(({ n }) => n.calls.id[0]);
const click = (root, id) => find(root, (n) => n.calls.id?.[0] === id)[0].n.calls.on_click[0]({}, { notify() {} });

test("page: rows by group, a chip narrows, opening a PR shows its Summary then Timeline", () => {
  const v = new FactoryPrs();
  v.init({}, cx);
  v.res = { doc: fixture, error: null, missing: false };
  const draw = () => layoutWidths(v.render(), 1400);
  assert.equal(ids(draw(), /^pr-acme/).length, 7);
  assert.deepEqual(ids(draw(), /^pr-detail$/), []);
  click(draw(), "chip-Drafts");
  assert.deepEqual(ids(draw(), /^pr-acme/), ["pr-acme/api#55"]);
  click(draw(), "pr-acme/api#55");
  assert.deepEqual(ids(draw(), /^pr-detail$/), ["pr-detail"]);
  assert.ok(find(draw(), (n) => text(n).includes("Rate-limit login")).length > 0);
  click(draw(), "tab-Timeline");
  assert.ok(find(draw(), (n) => text(n).includes("builder started slice 2 of 3")).length > 0);
});

test("menu: Pull requests and its badge show only with V2_UI on", () => {
  const menu = () => { const m = new FactoryMenu(); m.init({}, cx); m.prs = fixture; return layoutWidths(m.render(), 260); };
  fake.status = { ...fixture, factory: { name: "x" }, tickets: [], ui: { v2: false } };
  assert.deepEqual(ids(menu(), /^page-prs$/), []);
  fake.status.ui.v2 = true;
  assert.deepEqual(ids(menu(), /^page-prs$/), ["page-prs"]);
  assert.deepEqual(ids(menu(), /^prs-badge$/), ["prs-badge"]);
});

test("page: a PR with no checks (ci none) draws in the list and the detail, no undefined colour", () => {
  const v = new FactoryPrs();
  v.init({}, cx);
  const pr = { ...fixture.prs[0], ci: "none" };
  v.res = { doc: { ...fixture, prs: [pr] }, error: null, missing: false };
  const draw = () => layoutWidths(v.render(), 1400);
  click(draw(), `pr-${pr.repo}#${pr.number}`);
  const root = draw();
  assert.ok(find(root, (n) => text(n).includes("No checks")).length > 0);
  assert.deepEqual(find(root, (n) => n.calls.text_color && n.calls.text_color[0] === undefined), []);
});
