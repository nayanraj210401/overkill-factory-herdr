import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { shapeIssue } from "../lib/prs.js";
import { validateStatus } from "../lib/status.js";
import { fromStatus, shapeIssues, sendAsk, goalAsk, CHIPS } from "../lib/issues.js";

const sample = JSON.parse(readFileSync(new URL("../fixtures/acme-api/status.json", import.meta.url), "utf8"));
const rows = fromStatus(sample.issues, sample.tickets);
const nums = (r) => r.map((i) => i.number);

test("an issue row keeps what the page shows: author, comment count, body, times", () => {
  const i = shapeIssue({ number: 4, title: "x", url: "https://github.com/a/b/issues/4", labels: [{ name: "bug" }], author: { login: "maya" }, comments: [{}, {}], body: "why", createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-02T00:00:00Z" }, "a/b");
  assert.deepEqual([i.author, i.comments, i.body, i.created_at], ["maya", 2, "why", "2026-11-01T00:00:00Z"]);
  assert.equal(shapeIssue({ number: 5, title: "y", url: "https://github.com/a/b/issues/5" }, "a/b").comments, 0);
});

test("the sample status.json, issues included, passes its contract", () => {
  assert.deepEqual(validateStatus(sample).filter((e) => /^issues/.test(e)), []);
});

test("a ticket with the issue's number links it; search and chips narrow the list", () => {
  assert.deepEqual(rows.map((i) => i.ticket != null), [true, false, false]);
  assert.deepEqual(nums(shapeIssues(rows, { chips: ["Not queued"] })), [450, 398]);
  assert.deepEqual(nums(shapeIssues(rows, { chips: ["Has ticket"] })), [rows[0].number]);
  assert.deepEqual(nums(shapeIssues(rows, { q: "label:bug" })), [450]);
  assert.deepEqual(nums(shapeIssues(rows, { q: "maya" })), [rows[0].number, 398]);
  assert.deepEqual(CHIPS, ["Not queued", "Has ticket"]);
});

test("Send to factory runs `factory new <issue link>`; Edit as a goal prefills the add-ticket goal with the title", () => {
  const i = rows[1];
  assert.deepEqual(sendAsk(i).args, ["new", i.url]);
  const g = goalAsk(i);
  assert.equal(g.inputs.find((x) => x.key === "goal").value, i.title);
  assert.deepEqual(g.args, ["new", "@goal", "--note", "@note"]);
});

// Drawn: the page lists, opens an issue; the button is "Go to ticket #N" when linked, else "Send to factory".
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
const { cx, layoutWidths, find, text } = await import(FAKE);
const { default: FactoryIssues } = await import("../mods/factory-issues/main.js");
const click = (root, id) => find(root, (n) => n.calls.id?.[0] === id)[0].n.calls.on_click[0]({}, { notify() {}, stop_propagation() {} });
const has = (root, s) => find(root, (n) => text(n).includes(s)).length > 0;

test("page: rows, opening a linked and an unlinked issue shows the right button", () => {
  const v = new FactoryIssues();
  v.init({}, cx);
  v.rows = rows;
  const draw = () => layoutWidths(v.render(), 1400);
  assert.equal(find(draw(), (n) => /^issue-acme/.test(n.calls.id?.[0] ?? "")).length, 3);
  click(draw(), "issue-acme/api#421");
  assert.ok(has(draw(), "Go to ticket #421"));
  click(draw(), "issue-acme/api#450");
  assert.ok(has(draw(), "Send to factory") && has(draw(), "Edit as a goal"));
  click(draw(), "chip-Has ticket");
  assert.equal(find(draw(), (n) => /^issue-acme/.test(n.calls.id?.[0] ?? "")).length, 1);
});
