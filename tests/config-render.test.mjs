import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { fakeFor } from "./fake-gpui.mjs";

// The Settings page's real render() against tests/fake-gpui.mjs: the header, the two cards, the tabs,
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
const { fake, cx, find, layoutWidths } = await import(FAKE);
const { default: FactoryConfig } = await import("../mods/factory-config/main.js");

const deep = (el) => (typeof el !== "object" ? String(el) : (el.node ?? el).kids.map(deep).join(" "));
const status = JSON.parse(readFileSync("fixtures/acme-api/status.json", "utf8"));
const asks = [{ id: 5, from: "overwatch", to: "triager", text: "Do not split again", ticket: 10001 }, { id: 12, from: "overwatch", to: "babysitter", text: "Watch every PR", delivered: true }];

const SCOPE = "factory.settings-scope";
function draw(prep = () => {}) {
  fake.shared = {};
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
  assert.match(words, /Settings/);
  assert.doesNotMatch(words, /Config\b/);
  assert.match(words, /Pending notes 2/);
  assert.match(words, /Files 0/);
});

test("Settings: nav with counts, the real switches, editors and the Claude binaries", () => {
  const { ids, words } = draw((v) => { v.editors = { default: "code", commands: { code: "code -g", zed: "zed" } }; v.newUI = { account: true, factory: null, repo: null }; v.autoCreate = { value: "all" }; });
  for (const id of ["settings", "search", "nav-all", "nav-interface", "nav-scripts", "scripts.auto_create-off", "scripts.auto_create-read", "scripts.auto_create-all", "nav-editors", "nav-claude", "new-ui", "new-ui-switch", "new-sidebar", "new-sidebar-switch", "ticket-lead-switch", "editors", "editors-zed", "claude", "store-line"]) assert.ok(ids.has(id), id);
  assert.match(words, /All settings 6/);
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

// ---- the repo scope of the same page

const REPOS = [{ slug: "acme/api", path: "/x/api", lead: true }, { slug: "acme/web", path: "/x/web", lead: false }];
const yaml = readFileSync("fixtures/acme-api/.factory/factory.yaml", "utf8");
const { parseYaml } = await import("../lib/factoryyaml.js");

// A repo scope with its files, badges and checks filled in as the loop would.
function drawRepo(prep = () => {}, shared = {}) {
  fake.status = structuredClone(status);
  fake.shared = { "factory.index": [{ name: status.factory.name, dir: "", repos: REPOS }], ...shared };
  const v = new FactoryConfig();
  v.init({}, cx);
  const f = (path) => ({ path, language: path.endsWith(".md") ? "markdown" : "yaml" });
  v.repo.view.files = ["factory.yaml", "blueprints/quick.yaml", "steps/build.yaml", "agents/builder.md", "agents/lead.md", "prompts/stage.md"].map(f);
  v.repo.view.selected = v.repo.view.files[0];
  v.repo.doc = parseYaml(yaml);
  v.repo.listed = "/x/api"; // listed already: render does not reset the badges
  v.repo.badges = {
    "steps/build.yaml": { badge: "from global example", tone: "dim", note: null },
    "agents/builder.md": { badge: "from global example", tone: "dim", note: "differs from global example" },
    "prompts/stage.md": { badge: "overrides built-in", tone: "accent", note: null },
  };
  v.repo.checks = { "factory.yaml": [], "agents/builder.md": [] };
  prep(v);
  const tree = v.render();
  const all = find(tree, () => true);
  return { v, tree, ids: new Set(all.map(({ n }) => n.calls.id?.[0]).filter(Boolean)), words: deep(tree), byId: (id) => all.find(({ n }) => n.calls.id?.[0] === id)?.n };
}

test("the scope defaults to the repo while a factory is shown, global under All, and a click is remembered", () => {
  const first = drawRepo();
  assert.ok(first.ids.has("repo-tabs") && !first.ids.has("config-tabs") && !first.ids.has("daemon"));
  assert.match(first.words, /Global ~\/\.factory api \.factory/);
  assert.match(first.words, /acme\/api's own settings in \.factory\//);
  assert.equal(drawRepo(() => {}, { "factory.sidebar.repo": { all: true } }).ids.has("config-tabs"), true);
  delete fake.shared["factory.sidebar.repo"]; // back from All
  first.byId("scope-global").calls.on_click[0]({}, cx);
  assert.equal(fake.shared[SCOPE], "global");
  const again = new FactoryConfig();
  again.init({}, cx);
  assert.ok(find(again.render(), (n) => n.calls.id?.[0] === "config-tabs").length > 0, "global stays chosen");
  fake.shared[SCOPE] = "repo";
  assert.ok(find(again.render(), (n) => n.calls.id?.[0] === "repo-tabs").length > 0);
});

test("repo scope: header, schema line and the two tabs, Files with its count", () => {
  const { ids, words } = drawRepo();
  for (const id of ["ask-maintainer", "scope-switch", "scope-global", "scope-repo", "schema-line", "repo-tabs", "tab-overview", "tab-files"]) assert.ok(ids.has(id), id);
  assert.match(words, /Settings/);
  assert.match(words, /Local to this machine, never pushed/);
  assert.match(words, /✓ Schema passes/);
  assert.match(words, /Overview Files 6/);
});

test("Overview: a card per definition with values from factory.yaml; a link jumps to Files on factory.yaml", () => {
  const { ids, words, v, byId } = drawRepo((v) => { v.repo.view.selected = v.repo.view.files[3]; });
  for (const id of ["card-max_running", "card-budget", "card-grooming", "card-ticket_lead", "card-review", "card-hard_stops"]) assert.ok(ids.has(id), id);
  assert.match(words, /3M in · 150k out/);
  assert.match(words, /claude-sonnet-5-5/);
  assert.match(words, /feature, bugfix, chore/);
  assert.match(words, /warm-up 20, pause above 70%/);
  assert.ok(ids.has("open-budget"));
  byId("open-budget").calls.on_click[0]({}, cx);
  assert.equal(v.repo.tab, "files");
});

test("Overview with an empty factory.yaml shows dashes, no crash", () => {
  const { words, ids } = drawRepo((v) => { v.repo.doc = {}; });
  assert.ok(ids.has("card-budget"));
  assert.match(words, /Per ticket -/);
});

test("Files: grouped, quiet global text, badges only for differences, the checkbox filters", () => {
  const { ids, words, v } = drawRepo((v) => { v.repo.tab = "files"; });
  for (const g of ["SETTINGS", "BLUEPRINTS", "STEPS", "AGENTS", "PROMPTS"]) assert.ok(ids.has(`group-${g}`), g);
  assert.ok(ids.has("only-diff") && ids.has("repo-config-files") && ids.has("repo-config-open"));
  assert.match(words, /global/);
  assert.match(words, /edited/);
  assert.match(words, /overrides/);
  assert.doesNotMatch(words, /differs from|from global example/);
  v.repo.onlyDiff = true;
  const filtered = deep(v.render());
  assert.doesNotMatch(filtered, /BLUEPRINTS|STEPS/);
  assert.match(filtered, /AGENTS/);
  assert.match(filtered, /PROMPTS/);
});

test("a repo without .factory/ shows the empty state; under All the repo scope asks which factory", () => {
  const { ids, words } = drawRepo((v) => { v.repo.error = "acme/api has no .factory/ folder"; });
  assert.ok(ids.has("no-factory"));
  assert.match(words, /has no \.factory\/ folder/);
  const all = drawRepo(() => {}, { "factory.sidebar.repo": { all: true }, [SCOPE]: "repo" });
  assert.ok(all.ids.has("pick-one"));
});

test("⌘O opens the selected file of the Files tab that shows, and nothing on the others", () => {
  const target = () => fake.shared["factory.open-file"]?.config ?? null;
  drawRepo((v) => { v.repo.tab = "files"; v.repo.view.dir = "/x/api/.factory"; });
  assert.equal(target(), "/x/api/.factory/factory.yaml");
  drawRepo((v) => { v.repo.view.dir = "/x/api/.factory"; });
  assert.equal(target(), null);
});
