import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateStatus } from "../lib/status.js";
import { bsView, bsChip, bsStripTag, bsBanner, bsLine, bsFlow, bsMove, bsLabel, bsVerdicts, bsRoundBudget, bsEvents, leadHandoff } from "../lib/ticketbs.js";
import { sessionRows } from "../lib/ticketchat.js";

const status = JSON.parse(readFileSync(new URL("../fixtures/acme-api/status.json", import.meta.url)));
const T = (id) => structuredClone(status.tickets.find((t) => t.id === id));
const NOW = Date.parse("2026-11-21T10:00:00Z");
const [WATCH, ROUND, ASK, AWAY] = [10004, 10005, 10006, 10007];

test("the sample passes the contract and its four tickets are the four substates", () => {
  assert.deepEqual(validateStatus(status), []);
  assert.deepEqual([WATCH, ROUND, ASK, AWAY].map((id) => bsView(T(id), NOW).state), ["watch", "round", "ask", "away"]);
});

test("no view for a review ticket, a ticket with no watched PR, or a settled one", () => {
  assert.equal(bsView(T(10003), NOW), null);
  assert.equal(bsView(T(412), NOW), null);
  assert.equal(bsView({ ...T(WATCH), state: "merged" }, NOW), null);
});

test("chip: PR number, watched, CI; red and green tone", () => {
  const c = bsChip(bsView(T(WATCH), NOW));
  assert.deepEqual([c.value, c.tone], ["#512 · watched · CI green", "ok"]);
  const x = T(WATCH); x.pr.ci = "fail"; x.pr.ci_fail = "lint";
  assert.deepEqual([bsChip(bsView(x, NOW)).value, bsChip(bsView(x, NOW)).tone, bsChip(bsView(x, NOW)).tip], ["#512 · watched · CI red", "bad", "Failing: lint"]);
});

test("banner per substate; the strip tag only while a round is open", () => {
  const b = (id) => bsBanner(bsView(T(id), NOW), NOW);
  assert.equal(b(WATCH).head, "Nothing is running · watching PR #512");
  assert.match(b(WATCH).rest, /CI green · no review comments yet · the merge is yours/);
  assert.equal(b(WATCH).tone, "ask");
  assert.equal(b(ROUND).head, "Babysitter is fixing 2 comments");
  assert.match(b(ROUND).rest, /round 1 · @dana's review .* 148k tokens of 400k in/);
  assert.equal(b(ASK).head, "A review comment needs you");
  assert.equal(b(ASK).rest, "babysitter fixed 2 · 1 needs a product decision");
  assert.equal(b(AWAY).head, "Round 1 settled · watching PR #515");
  assert.match(b(AWAY).rest, /fixed 2, pushed back 1 · 1 while you were away/);
  assert.deepEqual([ROUND, ASK, AWAY, WATCH].map((id) => bsStripTag(bsView(T(id), NOW))), ["↺ review round 1 · babysitter", "↺ review round 1 · babysitter", null, null]);
  const w = { ...T(WATCH), state: "running", stage: "implement" };
  assert.equal(bsBanner(bsView(w, NOW), NOW), null, "a working ticket keeps the usual banner");
});

test("sidebar line per substate", () => {
  assert.deepEqual([WATCH, ROUND, ASK, AWAY].map((id) => bsLine(T(id))), [
    "PR #512 watched · your merge · 6 of 6 rules", "babysitter fixing 2 comments · round 1", "review comment needs you · round 1", "PR #515 watched · your merge · round 1 settled · 6 of 6 rules"]);
  assert.equal(bsLine(T(412)), null);
});

test("chat rows come only from journal events and round data: the lead handoff needs a journal row", () => {
  const rows = (t) => bsFlow(t, bsView(t, NOW), { now: NOW, files: { "REVIEW-ROUND-1.md": "x" } });
  const a = rows(T(ROUND));
  assert.ok(a.some((r) => r.who === "lead" && /handed round 1 to the babysitter/.test(r.bold)));
  assert.ok(a.some((r) => r.who === "pre-judge" && r.bold === "Pre-judged: fix 2 · push back 1."));
  assert.equal(a.find((r) => r.kind === "card").file, "REVIEW-ROUND-1.md");
  const x = T(ROUND); x.events = x.events.filter((e) => !/babysit/.test(e.text));
  assert.equal(leadHandoff(x), null);
  assert.ok(!rows(x).some((r) => r.who === "lead"), "no row says the lead handed it on: only the babysitter appears");
  assert.ok(rows(x).some((r) => r.who === "babysitter"));
  assert.equal(bsFlow(x, bsView(x, NOW), { now: NOW }).find((r) => r.kind === "card").file, null, "no REVIEW-ROUND-n.md file: no link");
  const w = rows(T(WATCH));
  assert.deepEqual(w.map((r) => r.kind), ["sys", "auto"]);
  assert.match(w[1].rest, /No review comments yet/);
});

test("away: a row for the pushback with the agreement, and Correct it is `factory label C3 fix`", () => {
  const t = T(AWAY);
  const away = bsFlow(t, bsView(t, NOW), { now: NOW }).filter((r) => r.kind === "away");
  assert.equal(away.length, 1);
  assert.equal(away[0].bold, "Away: pushed back on prompts/groom.md:12");
  assert.equal(away[0].rest, "your past verdicts agree 91% (needs 85%).");
  assert.deepEqual(away[0].fix.args, ["label", String(AWAY), "C3", "fix"]);
  t.round.agreement.rate = null;
  assert.match(bsFlow(t, bsView(t, NOW), { now: NOW }).find((r) => r.kind === "away").rest, /no agreement score yet \(needs 85%\)/);
  delete t.round.agreement;
  assert.match(bsFlow(t, bsView(t, NOW), { now: NOW }).find((r) => r.kind === "away").rest, /no agreement score/);
});

test("the corrected state: your verdict shows as 'You set C3 ... to fix', and the away count drops", () => {
  const t = T(AWAY);
  t.round.away_pushbacks = 0;
  Object.assign(t.round.comments[2], { verdict: "fix", decided_by: "you", state: "fixing" });
  const flow = bsFlow(t, bsView(t, NOW), { now: NOW });
  assert.ok(!flow.some((r) => r.kind === "away"));
  assert.ok(flow.some((r) => r.who === "you" && r.bold === "You set C3 on prompts/groom.md:12 to fix."));
});

test("Your move only for an escalation: two options, label then msg", () => {
  assert.equal(bsMove(T(ROUND), bsView(T(ROUND), NOW)), null);
  assert.equal(bsMove(T(AWAY), bsView(T(AWAY), NOW)), null);
  const t = T(ASK), m = bsMove(t, bsView(t, NOW));
  assert.equal(m.comment.id, 3);
  assert.deepEqual(m.options.map((o) => o.verdict), ["pushback", "fix"]);
  assert.match(m.why, /@dana asked on prompts\/groom\.md:12: "Can unresolved defaults also block the merge\?"/);
  assert.deepEqual(m.answer("pushback", "").steps, [["label", String(ASK), "C3", "pushback"]]);
  assert.deepEqual(m.answer("fix", " only new tickets ").steps, [["label", String(ASK), "C3", "fix"], ["msg", String(ASK), "Re C3 (prompts/groom.md:12): only new tickets"]]);
  assert.deepEqual(bsLabel(t, 3, "fix").args, ["label", String(ASK), "C3", "fix"]);
});

test("Your review verdicts and the round budget appear only when the data is there", () => {
  assert.deepEqual([bsVerdicts(T(ROUND)).count, bsVerdicts(T(ROUND)).rate], [11, 0.91]);
  assert.match(bsVerdicts(T(ROUND)).text, /away\.min_agreement/);
  const x = T(ROUND); delete x.round.agreement;
  assert.equal(bsVerdicts(x), null);
  assert.equal(bsVerdicts({ round: { agreement: { rate: null, examples: 0, min: 0.85, ok: false } } }), null);
  const b = bsRoundBudget(bsView(T(ROUND), NOW));
  assert.deepEqual([b.n, b.level, b.right], [1, "ok", "142k of 400k in · 6k of 40k out"]);
  delete x.round.budget;
  assert.equal(bsRoundBudget(bsView(x, NOW)), null);
  assert.equal(bsRoundBudget(bsView(T(AWAY), NOW)), null, "a closed round's cost is not stored");
});

test("activity: the journal plus the round's opening and closing as daemon rows", () => {
  const ev = bsEvents(T(AWAY));
  assert.ok(ev.some((e) => e.who === "daemon" && e.text === "opened review round 1 (3 comments)"));
  assert.ok(ev.some((e) => e.who === "daemon" && e.text === "closed review round 1"));
  assert.deepEqual(bsEvents(T(WATCH)), T(WATCH).events);
});

test("a babysitter session row is badged global agent", () => {
  const rows = [{ id: 4, stage: "babysit", agent: "babysitter", started_at: "2026-11-21T09:42:00Z", ended_at: null, terminal: "t12", usd: 0.04 }];
  const [r] = sessionRows(rows, NOW);
  assert.deepEqual([r.name, r.badge], ["babysitter · babysit", "global agent"]);
});
