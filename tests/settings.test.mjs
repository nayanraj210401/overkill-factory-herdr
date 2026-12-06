import { test } from "node:test";
import assert from "node:assert/strict";
import { SETTINGS, matchRows, visibleSections, navItems, editorOptions, claudeOptions, noteStatus } from "../lib/settings.js";

const schema = [
  { id: "a", title: "A", hint: "", rows: [
    { key: "density", title: "Density", type: "seg", options: ["Comfortable", "Compact"], desc: "Row height in lists." },
    { key: "show_cost", title: "Show cost", type: "switch", desc: "The Today line." },
  ] },
  { id: "b", title: "B", hint: "", rows: [{ key: "sound", title: "Play a sound", type: "switch", child: true, desc: "Only in the background." }] },
];

test("the shipped schema holds only the real settings", () => {
  assert.deepEqual(SETTINGS.map((s) => s.id), ["interface", "ticket-leads", "scripts", "editors", "claude"]);
  const ac = SETTINGS.find((s) => s.id === "scripts");
  assert.equal(ac.hint, "Set in the lead repo's .factory/factory.yaml");
  assert.deepEqual(ac.rows.map((r) => [r.key, r.type, r.options]), [["scripts.auto_create", "seg", ["off", "read", "all"]]]);
  assert.deepEqual(SETTINGS[0].rows.map((r) => [r.key, r.type, Boolean(r.child)]), [["V2_UI", "switch", false], ["V2_SIDEBAR", "switch", true]]);
  const types = new Set(SETTINGS.flatMap((s) => s.rows.map((r) => r.type)));
  assert.deepEqual([...types].sort(), ["paths", "radio", "seg", "switch"]);
  const keys = SETTINGS.flatMap((s) => s.rows.map((r) => r.key));
  assert.equal(new Set(keys).size, keys.length);
});

test("search matches the title, the key and the description, any case", () => {
  assert.deepEqual(matchRows(schema[0], "DENSITY").map((r) => r.key), ["density"]);
  assert.deepEqual(matchRows(schema[0], "show_cost").map((r) => r.key), ["show_cost"]);
  assert.deepEqual(matchRows(schema[0], "row height").map((r) => r.key), ["density"]);
  assert.deepEqual(matchRows(schema[0], "  ").length, 2);
  assert.deepEqual(matchRows(schema[0], "nothing like it"), []);
});

test("visibleSections narrows by section and search, and drops sections with no rows", () => {
  assert.deepEqual(visibleSections(schema).map((s) => s.id), ["a", "b"]);
  assert.deepEqual(visibleSections(schema, { sec: "b" }).map((s) => s.id), ["b"]);
  assert.deepEqual(visibleSections(schema, { query: "sound" }).map((s) => s.id), ["b"]);
  assert.deepEqual(visibleSections(schema, { sec: "a", query: "sound" }), []);
  assert.equal(visibleSections(schema, { sec: "a" })[0].rows.length, 2);
});

test("navItems: All settings first, then each section, counts follow the search", () => {
  assert.deepEqual(navItems(schema), [{ id: "all", title: "All settings", count: 3 }, { id: "a", title: "A", count: 2 }, { id: "b", title: "B", count: 1 }]);
  assert.deepEqual(navItems(schema, "cost").map((n) => n.count), [1, 1, 0]);
});

test("editorOptions marks the default; claudeOptions marks the one in use", () => {
  assert.deepEqual(editorOptions({ default: "zed", commands: { code: "code -g {file}", zed: "zed {file}" } }),
    [{ value: "code", label: "code", sub: "code -g {file}", on: false }, { value: "zed", label: "zed", sub: "zed {file}", on: true }]);
  assert.deepEqual(editorOptions(null), []);
  assert.deepEqual(claudeOptions({ path: "/b/claude", found: [{ path: "/a/claude", version: "2.1.0" }, { path: "/b/claude" }] }),
    [{ label: "/a/claude", sub: "2.1.0", on: false }, { label: "/b/claude", sub: "?", on: true }]);
  assert.deepEqual(claudeOptions(undefined), []);
});

test("noteStatus: about a ticket and waiting are open, delivered is done", () => {
  assert.deepEqual(noteStatus({ ticket: 7 }), { text: "about #7", open: true });
  assert.deepEqual(noteStatus({ delivered: true }), { text: "delivered", open: false });
  assert.deepEqual(noteStatus({}), { text: "waiting", open: true });
});
