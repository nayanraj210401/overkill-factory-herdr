import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateScriptsPage, autoCreateLine, headerTiles, budgetView, libraryGroups, libraryOrder, dailyBars, detailView, candidateRows, decisionRows, scriptButtons, kb } from "../lib/scripts.js";

const doc = JSON.parse(readFileSync(new URL("../fixtures/acme-api/scripts.json", import.meta.url), "utf8"));
const by = (n) => doc.scripts.find((s) => s.name === n);
const NOW = Date.parse("2026-12-06T10:00:00Z");

test("the sample scripts.json keeps the contract", () => assert.deepEqual(validateScriptsPage(doc), []));

test("header tiles: five, the change in calls per ticket reads as good when it falls", () => {
  const t = headerTiles(doc.totals);
  assert.deepEqual(t.map((x) => x.label), ["scripts in use", "calls saved", "output kept out of context", "tool calls per ticket", "candidates waiting"]);
  assert.equal(t[1].value, "1,009");
  assert.equal(t[2].value, "10.8 MB");
  assert.equal(t[3].value, "−6.1");
  assert.equal(t[3].tone, "good");
  assert.equal(headerTiles({ ...doc.totals, calls_per_ticket: [null, 3], output_saved_kb: -5 }).map((x) => x.value).slice(2, 4).join("|"), "−5 KB|–");
  assert.equal(headerTiles({ ...doc.totals, output_saved_kb: -5 })[2].tone, "warn");
});

test("the page carries scripts.auto_create, and a line says what it means", () => {
  assert.equal(doc.auto_create, "read");
  assert.match(validateScriptsPage({ ...doc, auto_create: "some" }).join(), /auto_create/);
  assert.match(validateScriptsPage({ ...doc, auto_create: undefined }).join(), /auto_create/);
  assert.equal(autoCreateLine("read"), "Auto-create: read-only scripts · change in Config");
  assert.match(autoCreateLine("all"), /any script/);
  assert.match(autoCreateLine("off"), /asks for every script/);
});

test("budget meter: the top scripts and \"other\" sum to spent, shares are of the limit", () => {
  const b = budgetView(doc.budget);
  assert.deepEqual(b.segments.map((s) => s.label), ["worktree-state", "pr-checks", "ticket-context", "test-changed", "other"]);
  assert.equal(new Set(b.segments.map((s) => s.tone)).size, 5);
  assert.equal(b.segments.reduce((a, s) => a + s.tokens, 0), b.spent);
  assert.equal(b.limit, 2100000);
  assert.ok(Math.abs(b.segments.reduce((a, s) => a + s.share, 0) - b.spent / b.limit) < 1e-9);
  assert.equal(b.title, "today 412k of 2M in, 30k of 100k out");
  assert.equal(b.left, "left 1.7M");
  assert.equal(b.resets, "resets 00:00 UTC");
  assert.equal(b.over, false);
});

test("budget meter without a cap: shares are of the spend, the line says so; no budget is null", () => {
  const b = budgetView({ ...doc.budget, limit: null, left: null });
  assert.equal(b.limit, null);
  assert.equal(b.left, "no cap");
  assert.match(b.title, /no cap/);
  assert.ok(Math.abs(b.segments.reduce((a, s) => a + s.share, 0) - 1) < 1e-9);
  assert.equal(budgetView(null), null);
  assert.equal(budgetView({ ...doc.budget, limit: { input: 1000, output: null } }).title.includes("30k out"), true);
});

test("library: Live, On trial, Archived; best saver first; empty groups dropped", () => {
  const g = libraryGroups(doc.scripts);
  assert.deepEqual(g.map((x) => x.title), ["Live", "On trial", "Archived"]);
  assert.deepEqual(g[0].rows.map((r) => r.name), ["ticket-context", "pr-checks"]);
  assert.deepEqual(g[1].rows.map((r) => r.name), ["worktree-state", "test-changed"]);
  assert.equal(g[2].rows[0].runs, "");
  assert.equal(g[0].rows[0].runs, "184 runs");
  assert.equal(libraryGroups(doc.scripts.filter((s) => s.state === "live")).length, 1);
  assert.equal(libraryOrder(doc.scripts)[0], "global/ticket-context");
});

test("detail: replaces becomes one call with KB, null sizes show a dash, negative saving warns", () => {
  const d = detailView(by("ticket-context"), NOW);
  assert.equal(d.replaces.title, "5 calls → 1");
  assert.match(d.replaces.summary, /saves 4 calls and about 27\.9 KB → 2\.9 KB/);
  assert.equal(d.replaces.calls[3].kb, "14.6 KB");
  assert.equal(d.adoption.text, "Adoption 91% · 18 sessions made the calls by hand");
  assert.equal(d.brief.length, 3);
  const w = detailView(by("worktree-state"), NOW);
  assert.equal(w.replaces.calls[0].kb, "–");
  assert.doesNotMatch(w.replaces.summary, /KB/);
  assert.equal(w.stats[2].tone, null);
  assert.equal(w.adoption.text.startsWith("Adoption –"), true);
  const a = detailView(by("lint-explain"), NOW);
  assert.equal(a.stats[2].tone, "warn");
  assert.equal(a.stats[2].value, "−217 KB");
  assert.deepEqual(a.brief, []);
  assert.match(a.briefNote, /Archived/);
});

test("detail: history is in date order; runs rows show the result", () => {
  const d = detailView(by("ticket-context"), NOW);
  assert.deepEqual(d.history.map((h) => h.at), [...d.history.map((h) => h.at)].sort());
  assert.ok(d.history.some((h) => h.text.startsWith("learner: keep")));
  assert.deepEqual(d.runsRows.map((r) => r.result), ["ok", "exit 1"]);
  assert.equal(d.runsRows[0].ticket, "#418");
});

test("30-day bars: shares of the busiest day", () => {
  const bars = dailyBars([{ day: "a", runs: 3, misses: 1 }, { day: "b", runs: 1, misses: 0 }]);
  assert.deepEqual(bars.map((b) => [b.runsShare, b.missShare]), [[0.75, 0.25], [0.25, 0]]);
  assert.equal(dailyBars([{ day: "a", runs: 0, misses: 0 }])[0].runsShare, 0);
  assert.equal(detailView(by("ticket-context"), NOW).bars.length, 30);
});

test("buttons send the exact requests to the maintainer, never edit a script", () => {
  const live = scriptButtons(by("test-changed"));
  assert.deepEqual(live.map((b) => b.id), ["change", "live", "archive"]);
  assert.deepEqual(live[1].ask.args, ["ask", "maintainer", 'Make factory script "test-changed" live: run factory script live test-changed', "--why", "Asked from the Scripts page"]);
  assert.deepEqual(live[2].ask.args, ["ask", "maintainer", 'Move factory script "test-changed" to .factory/scripts/.archive/: run factory script archive test-changed', "--why", "Asked from the Scripts page"]);
  assert.deepEqual(scriptButtons(by("ticket-context")).map((b) => b.id), ["change", "archive"]);
  assert.equal(scriptButtons(by("ticket-context"))[1].ask.args[2], 'Move factory script "ticket-context" to ~/.factory/scripts/.archive/: run factory script archive ticket-context');
  const [restore] = scriptButtons(by("lint-explain"));
  assert.equal(restore.ask.args[2], 'Move factory script "lint-explain" out of .factory/scripts/.archive/: run factory script restore lint-explain');
  assert.deepEqual(live[0].ask.args, ["ask", "maintainer", 'Fix factory script "test-changed" (.factory/scripts/)', "--why", "@why"]);
  assert.equal(live[0].ask.inputs[0].required, true);
  assert.equal(live[0].key, "e");
});

test("candidates: most repeated first; only a new, independent run gets the learner button", () => {
  const rows = candidateRows(doc.candidates);
  assert.deepEqual(rows.map((r) => r.meta), ["30 tickets".replace("30 tickets", "12 tickets · 30 runs · 41 KB output"), "8 tickets · 19 runs · 94 KB output", "3 tickets · 4 runs · 12 KB output"]);
  assert.deepEqual(rows.map((r) => r.button?.id ?? null), [null, "spec", null]);
  assert.deepEqual(rows[1].button.ask.args, ["ask", "learner", "Spec a factory script for: Bash: gh pr view > Bash: gh pr diff > Bash: gh api pulls comments", "--why", "8 tickets, 19 runs, 94 KB"]);
  assert.match(rows[2].note, /depends on the one before/);
  assert.equal(rows[0].stateLabel, "asked the maintainer");
  assert.equal(rows[0].request, "request #112 · ticket-brief");
});

test("decisions: newest first; an open Overwatch question links to Overwatch", () => {
  const rows = decisionRows(doc.decisions, NOW);
  assert.deepEqual(rows.map((r) => r.script), ["worktree-state", "ticket-context", "lint-explain"]);
  assert.deepEqual(rows.map((r) => r.overwatch), [true, false, false]);
  assert.equal(rows[0].verdict, "needs you");
  assert.equal(decisionRows([{ ...doc.decisions[0], ask: { ...doc.decisions[0].ask, state: "done" } }], NOW)[0].overwatch, false);
  assert.equal(decisionRows([{ ...doc.decisions[0], ask: { ...doc.decisions[0].ask, to: "maintainer" } }], NOW)[0].overwatch, false);
});

test("kb formats MB, null and negatives", () => {
  assert.deepEqual([kb(0.5), kb(2048), kb(null), kb(-1536)], ["0.5 KB", "2 MB", "–", "−1.5 MB"]);
});
