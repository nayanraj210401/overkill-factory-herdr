import { test } from "node:test";
import assert from "node:assert/strict";
import { HANDOFF_NOTE, draftOf, withDraft, blankDraft, draftRow, newTicketId, draftRun, draftBlueprints, DRAFT_ID } from "../lib/draft.js";
import { sidebarView, rowTitle } from "../lib/sidebar.js";

test("a draft is kept per factory and goes away with no daemon call", () => {
  const a = withDraft(null, "/f/a", blankDraft());
  assert.deepEqual(draftOf(a, "/f/a"), { path: null, bp: null });
  assert.equal(draftOf(a, "/f/b"), null);
  assert.equal(withDraft(a, "/f/a", null), null);
  assert.deepEqual(Object.keys(withDraft(a, "/f/b", blankDraft())), ["/f/a", "/f/b"]);
});

test("the id comes from what factory new prints", () => {
  assert.equal(newTicketId("#10071 Rate-limit added; the triage agent grooms it"), 10071);
  assert.equal(newTicketId("factory: nothing"), null);
});

test("Talk it through is new then groom; Already groomed is new --start with the blueprint", () => {
  assert.deepEqual(draftRun("talk", " fix login ").steps, [["new", "fix login"], ["groom", "@id"]]);
  assert.deepEqual(draftRun("groomed", "fix login", "quick").steps, [["new", "fix login", "--blueprint", "quick", "--start"]]);
  assert.deepEqual(draftRun("groomed", "fix login").steps, [["new", "fix login", "--start"]]);
  assert.ok(draftRun("talk", "  ").error);
});

test("blueprint chips leave out the ones triage never picks", () => {
  assert.deepEqual(draftBlueprints(["quick", "maintenance", "factory", "standard"]), ["quick", "standard"]);
  assert.deepEqual(draftBlueprints(null), []);
});

test("the draft is the first row of Drafts, titled New ticket, and no ticket", () => {
  const v = sidebarView({ factory: { name: "f" }, tickets: [] }, [], Date.now(), draftRow());
  assert.deepEqual(v.drafts.map((r) => [r.ticket, r.kind, rowTitle(r)]), [[DRAFT_ID, "draft", "New ticket"]]);
  assert.equal(sidebarView({ factory: { name: "f" }, tickets: [] }, [], Date.now()).drafts.length, 0);
});

test("Hand it to the factory is new with the hand-off note, then groom", () => {
  assert.deepEqual(draftRun("auto", "fix login").steps, [["new", "fix login", "--note", HANDOFF_NOTE], ["groom", "@id"]]);
});
