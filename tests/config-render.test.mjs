import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { fakeFor } from "./fake-gpui.mjs";

// The Config page's real render() against tests/fake-gpui.mjs: the header, the two cards, the tabs,
// and the schema-driven Settings tab (the shipped schema, and a fixture that has every control type).
const FAKE = pathToFileURL("tests/fake-gpui.mjs").href;
const LIB = pathToFileURL("lib/").href;
const EMPTY = `data:text/javascript,${encodeURIComponent("export default [];")}`;
registerHooks({
  resolve(spec, ctx, next) {
    if (fakeFor(spec)) return { url: fakeFor(spec), shortCircuit: true };
    if (spec === "./sample.js" || spec === "./sample-reviews.js" || spec === "./sample-prs.js" || spec === "./lib/cli.js") return { url: EMPTY, shortCircuit: true };
    if (spec.startsWith("./lib/") && ctx.parentURL?.includes("/mods/")) return next(new URL(spec.slice(6), LIB).href, ctx);
    return next(spec, ctx);
  },
});
const { fake, cx, find } = await import(FAKE);
const { default: FactoryConfig } = await import("../mods/factory-config/main.js");

const deep = (el) => (typeof el !== "object" ? String(el) : (el.node ?? el).kids.map(deep).join(" "));
const status = JSON.parse(readFileSync("fixtures/acme-api/status.json", "utf8"));
const asks = [{ id: 5, from: "overwatch", to: "triager", text: "Do not split again", ticket: 10001 }, { id: 12, from: "overwatch", to: "babysitter", text: "Watch every PR", delivered: true }];

function draw(prep = () => {}) {
  fake.status = { ...structuredClone(status), asks, claude: { path: "/b/claude", why: "newest", found: [{ path: "/a/claude", version: "2.1.1" }, { path: "/b/claude", version: "2.1.3" }] } };
  const v = new FactoryConfig();
  v.init({}, cx);
  prep(v);
  const tree = v.render();
  const all = find(tree, () => true);
  return { v, ids: new Set(all.map(({ n }) => n.calls.id?.[0]).filter(Boolean)), words: deep(tree), byId: (id) => all.find(({ n }) => n.calls.id?.[0] === id)?.n };
}

test("header, both cards and the three tabs with counts; the old banner is gone", () => {
  const { ids, words } = draw();
  for (const id of ["ask-maintainer", "daemon", "updates", "config-tabs", "tab-settings", "tab-files", "tab-notes"]) assert.ok(ids.has(id), id);
  assert.ok(!ids.has("maintainer-line"));
  assert.match(words, /Config/);
  assert.match(words, /Pending notes 2/);
  assert.match(words, /Files 0/);
});

test("Settings: nav with counts, the real switches, editors and the Claude binaries", () => {
  const { ids, words } = draw((v) => { v.editors = { default: "code", commands: { code: "code -g", zed: "zed" } }; v.newUI = { account: true, factory: null, repo: null }; });
  for (const id of ["settings", "search", "nav-all", "nav-interface", "nav-editors", "nav-claude", "new-ui", "new-ui-switch", "new-sidebar", "new-sidebar-switch", "ticket-lead-switch", "editors", "editors-zed", "claude", "store-line"]) assert.ok(ids.has(id), id);
  assert.match(words, /All settings 5/);
  assert.match(words, /default/);
  assert.match(words, /in use/);
  assert.match(words, /2\.1\.3/);
  assert.doesNotMatch(words, /Density|Theme|Notifications/);
});

test("a switch says On, and a factory.yaml override shows its note", () => {
  const { ids, words } = draw((v) => { v.newUI = { account: true, factory: false, repo: "/r/acme" }; });
  assert.match(words, /acme's factory\.yaml sets it off/);
  assert.ok(ids.has("new-ui-note"));
  assert.match(words, /On/);
});

test("search narrows the rows and the nav counts", () => {
  const { ids, words } = draw((v) => { v.query = "sidebar"; });
  assert.ok(ids.has("new-sidebar-switch"));
  assert.ok(!ids.has("new-ui-switch") && !ids.has("editors"));
  assert.match(words, /All settings 1/);
  assert.match(draw((v) => { v.query = "zzz"; }).words, /No setting matches/);
});

test("a section picked in the nav shows only that section", () => {
  const { ids } = draw((v) => { v.sec = "claude"; });
  assert.ok(ids.has("claude") && !ids.has("new-ui-switch"));
});

const fixture = [
  { id: "ui", title: "Display", hint: "sample", rows: [
    { key: "density", title: "Density", type: "seg", options: ["Comfortable", "Compact"], desc: "Row height." },
    { key: "show_cost", title: "Show cost", type: "switch", restart: true, desc: "The Today line." },
    { key: "sound", title: "Sound", type: "switch", child: true, desc: "In the background." },
    { key: "pick", title: "Pick one", type: "radio", options: [{ value: "a", label: "alpha", sub: "cmd a", on: true }, { value: "b", label: "beta", sub: "cmd b", on: false }], desc: "A list." },
    { key: "bins", title: "Binaries", type: "paths", options: [{ label: "/x/bin", sub: "1.0", on: true }], desc: "Read-only." },
  ] },
];

test("a schema with every control type renders each; extra sections and search work with no layout change", () => {
  const { ids, words, byId } = draw((v) => { v.schema = fixture; });
  for (const id of ["density-Compact", "show_cost", "show_cost-switch", "sound", "pick-b", "bins-/x/bin", "nav-ui"]) assert.ok(ids.has(id), id);
  assert.match(words, /needs restart/);
  assert.match(words, /default/);
  assert.match(words, /in use/);
  assert.equal(byId("sound").calls.pl[0], 38);
  assert.equal(byId("show_cost").calls.pl[0], 18);
  assert.match(draw((v) => { v.schema = fixture; v.query = "binar"; }).words, /All settings 1/);
});

test("Pending notes: a row per note with its status chip; Files has the viewer list", () => {
  const notes = draw((v) => { v.tab = "notes"; });
  assert.ok(notes.ids.has("note-5") && notes.ids.has("note-12"));
  assert.match(notes.words, /about #10001/);
  assert.match(notes.words, /delivered/);
  assert.match(notes.words, /from Overwatch to/);
  assert.ok(draw((v) => { v.tab = "files"; }).ids.has("config-files"));
});

test("Daemon card: buttons follow the state, Uninstall is the danger one, Start at login is a box", () => {
  const { ids, byId } = draw((v) => { v.daemon = { installed: true, state: "running", pid: 7, at_login: true }; });
  for (const id of ["d-restart", "d-logs", "d-uninstall", "d-login"]) assert.ok(ids.has(id), id);
  assert.equal(byId("d-uninstall").calls.text_color[0], "color:ansi1");
  assert.ok(draw((v) => { v.daemon = { installed: false }; }).ids.has("d-install"));
});

test("Updates card: check, details toggle, and the details open on demand", () => {
  const closed = draw();
  assert.ok(closed.ids.has("u-check") && closed.ids.has("u-details") && !closed.ids.has("updates-details"));
  const open = draw((v) => { v.detailsOpen = true; });
  assert.ok(open.ids.has("updates-details"));
  assert.match(open.words, /INSTALLED/);
});
