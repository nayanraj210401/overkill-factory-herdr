import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseYaml, overviewCards, CARDS } from "../lib/factoryyaml.js";

const rows = (cards, title) => Object.fromEntries(cards.find((c) => c.title === title).rows.map((r) => [r.k, r.v]));

test("parses maps, flow maps and lists, block lists, quotes and comments", () => {
  const doc = parseYaml(`# top
name: acme   # trailing
repos: [a/b, c/d]
defaults: { harness: claude, model: "x: y", effort: medium }
budget:
  per_ticket: { input: 3M, output: 150k }
  headroom: 1.5
hard_stops:
  - push-to-main
  - secrets
learn:
  warmup_tickets: 8
  nested:
    deep: true
`);
  assert.deepEqual(doc.repos, ["a/b", "c/d"]);
  assert.deepEqual(doc.defaults, { harness: "claude", model: "x: y", effort: "medium" });
  assert.deepEqual(doc.budget, { per_ticket: { input: "3M", output: "150k" }, headroom: 1.5 });
  assert.deepEqual(doc.hard_stops, ["push-to-main", "secrets"]);
  assert.equal(doc.learn.nested.deep, true);
  assert.equal(doc.name, "acme");
});

test("junk, empty and non-map input give an empty doc, never a throw", () => {
  for (const t of ["", null, undefined, "- a\n- b", "just words", "a: [unclosed", "\t\t:::"]) assert.doesNotThrow(() => parseYaml(t));
  assert.deepEqual(parseYaml(""), {});
  assert.deepEqual(parseYaml("- a"), {});
});

test("the sample repo's factory.yaml fills the cards", () => {
  const cards = overviewCards(parseYaml(readFileSync("fixtures/acme-api/.factory/factory.yaml", "utf8")));
  assert.deepEqual(cards.map((c) => c.title), CARDS.map((c) => c.title));
  assert.deepEqual(rows(cards, "Run"), { "Max running": "3", Harness: "claude", Model: "claude-sonnet-5-5", Effort: "medium", Merge: "human" });
  const b = rows(cards, "Budget");
  assert.deepEqual([b["Per ticket"], b.Headroom, b["Per day"], b["Per PR"]], ["3M in · 150k out", "1.5×", "40M in · 2M out", "-"]);
  assert.equal(rows(cards, "Grooming").Blueprints, "feature, bugfix, chore");
  assert.equal(rows(cards, "Safety").Learning, "warm-up 20, pause above 70%");
  assert.equal(rows(cards, "Safety")["Draft PRs"], "-");
});

test("missing keys show a dash; ticket lead, peer review and per-PR budget read their own blocks", () => {
  const empty = overviewCards({});
  assert.ok(empty.every((c) => c.rows.every((r) => r.v === "-")));
  const cards = overviewCards(parseYaml(`ticket_lead:
  enabled: off
  idle_minutes: 10
  escalate: [medium-risk, high-risk]
review:
  queue: [requested]
  blueprint: peer-review
  levels: { low: { output: submit }, medium: {}, high: {} }
  budget: { per_pr: 400k/40k }
pr: { draft: true }
`));
  assert.deepEqual(rows(cards, "Ticket lead"), { Enabled: "no", "Idle after": "10 min", Escalates: "medium-risk, high-risk" });
  assert.deepEqual(rows(cards, "Peer review"), { Queue: "requested", Blueprint: "peer-review", Agent: "-", Levels: "low · medium · high" });
  assert.equal(rows(cards, "Budget")["Per PR"], "400k in · 40k out");
  assert.equal(rows(cards, "Safety")["Draft PRs"], "yes");
});

test("cards are data: a new definition is one entry", () => {
  const cards = overviewCards({ memory: { chunk_days: 7 } }, [{ title: "Memory", key: "memory", rows: [["Chunk", "memory.chunk_days", (v) => `${v} d`]] }]);
  assert.deepEqual(cards, [{ title: "Memory", key: "memory", rows: [{ k: "Chunk", v: "7 d" }] }]);
});
