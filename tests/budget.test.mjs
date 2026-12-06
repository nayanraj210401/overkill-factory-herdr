import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { budgetBar, parkedByBudget, whereItWent, raiseBudget, budgetBanner, budgetRows } from "../lib/ticketv2.js";

const status = JSON.parse(readFileSync(new URL("../fixtures/acme-api/status.json", import.meta.url)));
const byId = (id) => structuredClone(status.tickets.find((t) => t.id === id));
const tk = (inp, out, o = {}) => ({ id: 7, state: "running", tokens: { input: inp, output: out }, budget: { input: 1000, output: 100 }, usd: 1.05, session: 1, detail: null, ...o });

test("the fraction is the larger of input and output, uncapped; the bar fill is capped", () => {
  assert.equal(budgetBar(tk(350, 10)).pct, 35);
  assert.equal(budgetBar(tk(100, 90)).pct, 90);
  assert.equal(budgetBar(tk(100, 90)).by, "out");
  const over = budgetBar(tk(1200, 10));
  assert.deepEqual([over.pct, over.fill], [120, 1]);
});

test("levels: ok below the warn share, warn from it, out at 100%", () => {
  assert.equal(budgetBar(tk(799, 0)).level, "ok");
  assert.equal(budgetBar(tk(800, 0)).level, "warn");
  assert.equal(budgetBar(tk(999, 0)).level, "warn");
  assert.equal(budgetBar(tk(1000, 0)).level, "out");
  assert.equal(budgetBar(tk(500, 0), 0.5).level, "warn", "a configured warn_at moves the tick and the level");
  assert.equal(budgetBar(tk(500, 0), 0.5).tick, 0.5);
});

test("only a ticket the daemon parked with 'Budget used up' is spent", () => {
  const spent = tk(1000, 10, { state: "parked", needs: { kind: "parked", text: "Budget used up (1k/1k in, 10/100 out). Raise the budget or drop the ticket" } });
  assert.equal(parkedByBudget(spent), true);
  assert.equal(budgetBar(spent).spent, true);
  const retries = tk(1000, 10, { state: "parked", needs: { kind: "parked", text: "Verify retries used up" } });
  assert.equal(budgetBar(retries).spent, false);
  assert.equal(budgetBar(retries).level, "out", "the colour follows the numbers");
  assert.equal(parkedByBudget(tk(1000, 10, { needs: { text: "Budget used up (x)" } })), false, "a running ticket is not parked");
});

test("the daemon warns only while a ticket runs; a quiet ticket has no rows", () => {
  const w = budgetBar(tk(850, 0));
  assert.equal(w.warned, true);
  assert.match(budgetRows(null, w)[0].text, /^Budget warning: 85%/);
  assert.match(budgetRows(null, w)[0].rest, /Nothing for you to do yet/);
  assert.equal(budgetBar(tk(850, 0, { state: "paused" })).warned, false);
  assert.deepEqual(budgetRows(null, budgetBar(tk(350, 0))), []);
  assert.deepEqual(budgetRows(null, null), []);
});

test("labels: counts and cost on the left, session and context on the right, the percent on the bar", () => {
  const b = budgetBar(byId(412));
  assert.equal(b.left, "2.5M in · 64k out · $1.80");
  assert.equal(b.session, "session 2 · handoff at 60%");
  assert.equal(b.right, "83% of token budget");
  assert.equal(b.limit, "3M in · 150k out");
});

test("banner: a warned ticket adds its percent; a spent one says it is out of budget", () => {
  assert.equal(budgetBanner("2 agents working", budgetBar(tk(350, 0))), "2 agents working");
  assert.equal(budgetBanner("1 agent working", budgetBar(tk(840, 0))), "1 agent working · budget 84% used");
  const spent = budgetBar(byId(425));
  assert.equal(spent.spent, true);
  assert.match(budgetBanner("Parked", spent), /Out of budget · parked, waiting on you/);
  assert.equal(budgetBanner("x", null), "x");
});

test("sample tickets: 418 is normal (~35%), 412 near the limit, 425 spent and parked", () => {
  assert.deepEqual([418, 412, 425].map((id) => budgetBar(byId(id)).level), ["ok", "warn", "out"]);
  assert.equal(budgetBar(byId(418)).pct, 35);
  assert.equal(budgetBar(byId(425)).spent, true);
  assert.equal(budgetBar(byId(431)), null, "a queued ticket has nothing to show");
});

test("where it went: cost per agent and stage summed, biggest first, rows with no cost left out", () => {
  const rows = [{ stage: "groom", agent: "triage", usd: 0.2 }, { stage: "implement", agent: "builder", usd: 0.7 }, { stage: "implement", agent: "builder", usd: 0.3 }, { stage: "verify", usd: 0 }, { stage: "chat", usd: 0.1 }];
  const w = whereItWent(rows);
  assert.deepEqual(w.map((r) => [r.name, r.cost]), [["builder · implement", "$1.00"], ["triage · groom", "$0.20"], ["your session", "$0.10"]]);
  assert.equal(Math.round(w[0].share * 100), 77);
  assert.deepEqual(whereItWent([]), []);
  assert.deepEqual(whereItWent(null), []);
});

test("raise: 1.5x through the existing factory budget command, then answer restarts the stage", () => {
  const r = raiseBudget(byId(425));
  assert.equal(r.text, "4.5M/225k");
  assert.deepEqual(r.steps[0], ["budget", "425", "4.5M/225k"]);
  assert.deepEqual(r.steps[1].slice(0, 2), ["answer", "425"]);
});
