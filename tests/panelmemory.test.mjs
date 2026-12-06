import { test } from "node:test";
import assert from "node:assert/strict";
import { memoryHint, digestCard, digestLists, sessionList, leadCost, approxTokens, GLYPHS } from "../lib/panelmemory.js";

const sleepOn = { ui: { v2: true }, ticket_lead: { enabled: true, mode: "sleep" } };
const evs = [{ kind: "lead-wake", text: "w" }, { kind: "lead-sleep", text: "lead slept after 2 min, 3000 tokens in, 1000 out" }];

test("memory hint: asleep, with wakes, tokens and cost", () => {
  const h = memoryHint(sleepOn, { events: evs }, [{ agent: "lead", usd: "0.05" }]);
  assert.match(h.title, /asleep/);
  assert.equal(h.stats, "1 wake · about 4.0k tokens each · $0.05 in all · idle cost $0.00");
});
test("memory hint: always-on and no lead", () => {
  assert.match(memoryHint({ ui: { v2: true }, ticket_lead: { enabled: true } }, {}, []).title, /always on/);
  assert.match(memoryHint({}, {}, []).title, /No ticket lead/);
});
test("digest card and lists", () => {
  const c = digestCard({ text: "x".repeat(8000), event: 3 }, { age: "updated 2m ago" });
  assert.equal(c.right, "v3 · 2.0k tokens · updated 2m ago");
  assert.equal(digestCard(null, null).has, false);
  const l = digestLists([{ heading: "Decisions from the owner", lines: ["- keep going", "- split only if asked"] }, { heading: "State", lines: ["x"] }]);
  assert.deepEqual(l, { answers: ["keep going", "split only if asked"], lessons: [] });
});
test("sessions: glyphs, yours, asleep lead, wake", () => {
  const rows = [
    { id: 1, stage: "implement", agent: "builder", terminal: "t1", started_at: "2026-01-01T00:00:00Z" },
    { id: 2, stage: "chat", agent: "claude", terminal: "t2", started_at: "2026-01-01T00:01:00Z" },
    { id: 3, stage: "plan", agent: "planner", ended_at: "2026-01-01T00:02:00Z", transcript: "/x.jsonl", started_at: "2026-01-01T00:00:00Z" },
  ];
  const l = sessionList({ rows, ticket: { state: "running" }, status: sleepOn, now: Date.parse("2026-01-01T00:10:00Z") });
  assert.equal(l[0].name, "Ticket lead");
  assert.equal(l[0].button, "Wake");
  const mine = l.find((x) => x.own);
  assert.equal(mine.badge, "yours");
  assert.equal(mine.glyph, GLYPHS.live);
  assert.equal(l.find((x) => x.id === 3).button, "Replay");
  assert.equal(l.find((x) => x.id === 1).button, "Attach");
});
test("sessions: asks and parked states", () => {
  const rows = [{ id: 1, stage: "implement", agent: "builder", terminal: "t1", started_at: "2026-01-01T00:00:00Z" }];
  assert.equal(sessionList({ rows, ticket: { terminal: "t1" }, status: {}, kind: "asks" })[0].state, "asks");
  const ended = [{ id: 1, stage: "implement", agent: "builder", ended_at: "2026-01-01T00:05:00Z", started_at: "2026-01-01T00:00:00Z" }];
  assert.equal(sessionList({ rows: ended, ticket: { state: "parked" }, status: {}, kind: "parked" })[0].state, "parked");
  assert.equal(leadCost([{ agent: "lead", usd: 0.5 }, { agent: "builder", usd: 9 }]), 0.5);
  assert.equal(approxTokens("abcdefgh"), 2);
});
