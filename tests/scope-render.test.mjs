import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { fakeFor } from "./fake-gpui.mjs";

// The one scope, drawn: the rail's pick and the repo filter reach the sidebar, Tickets, Menu,
// Blueprint and Settings' repo scope through lib/store.js. Real render() against tests/fake-gpui.mjs.
const FAKE = pathToFileURL("tests/fake-gpui.mjs").href;
const LIB = pathToFileURL("lib/").href;
const EMPTY = `data:text/javascript,${encodeURIComponent("export default null;")}`;
registerHooks({
  resolve(spec, ctx, next) {
    if (fakeFor(spec)) return { url: fakeFor(spec), shortCircuit: true };
    if (spec === "./sample.js" || spec === "./sample-reviews.js" || spec === "./sample-prs.js") return { url: EMPTY, shortCircuit: true };
    if (spec === "./lib/cli.js") return { url: EMPTY, shortCircuit: true };
    if (spec.startsWith("./lib/") && ctx.parentURL?.includes("/mods/")) return next(new URL(spec.slice(6), LIB).href, ctx);
    return next(spec, ctx);
  },
});

const { fake, cx, layoutWidths, find, text } = await import(FAKE);
const { default: FactoryTickets } = await import("../mods/factory-tickets/main.js");
const { default: FactoryList } = await import("../mods/factory-list/main.js");
const { default: FactoryMenu } = await import("../mods/factory-menu/main.js");
const { default: FactoryBlueprint } = await import("../mods/factory-blueprint/main.js");
const { default: FactoryConfig } = await import("../mods/factory-config/main.js");
const { default: FactoryMetrics } = await import("../mods/factory-metrics/main.js");

const PICK = "factory.sidebar.repo";
const REPO = "factory.sidebar.subrepo";

function setup() {
  const s = JSON.parse(readFileSync("fixtures/acme-api/status.json", "utf8"));
  s.factory.repos = ["acme/api", "acme/web"];
  const running = s.tickets.filter((t) => t.state === "running");
  running[0].repos = [{ slug: "acme/api", lead: true }];
  running[1].repos = [{ slug: "acme/web", lead: true }];
  fake.status = s;
  const repos = [{ slug: "acme/api", path: "/x/api", lead: true }, { slug: "acme/web", path: "/x/web", lead: false }];
  const shop = { factory: { name: "shop", repo: "acme/shop" }, tickets: [{ ...s.tickets[0], id: 900, title: "Shop ticket", state: "running" }] };
  fake.shared = {
    "factory.index": [{ name: s.factory.name, dir: "", repos }, { name: "shop", dir: "", repos: [{ slug: "acme/shop", path: "/x/shop", lead: true }] }],
    "factory.all": [{ factory: { name: s.factory.name, repo: s.factory.repo }, tickets: s.tickets }, shop],
  };
  return { s, running };
}
beforeEach(() => { fake.shared = {}; });

const ids = (root, re) => find(root, (n) => re.test(n.calls.id?.[0] ?? "")).map(({ n }) => n.calls.id[0]);
const sidebar = () => { const v = new FactoryTickets(); v.init({}, cx); return layoutWidths(v.render(), 268); };
const click = (root, id) => find(root, (n) => n.calls.id?.[0] === id)[0].n.calls.on_click[0]();

test("sidebar: a multi-repo factory shows one repo filter under its name; picking a repo narrows the list", () => {
  const { running } = setup();
  const all = ids(sidebar(), /^t-/);
  assert.ok(all.includes(`t-${running[0].id}`) && all.includes(`t-${running[1].id}`));
  assert.deepEqual(ids(sidebar(), /^sub-/), ["sub-all", "sub-acme/api", "sub-acme/web"]);
  click(sidebar(), "sub-acme/web");
  assert.deepEqual(fake.shared[REPO], { "acme-api": "acme/web" });
  const web = ids(sidebar(), /^t-/);
  assert.ok(web.includes(`t-${running[1].id}`) && !web.includes(`t-${running[0].id}`));
  click(sidebar(), "sub-all");
  assert.deepEqual(fake.shared[REPO], {});
});

test("sidebar: a one-repo factory has no repo filter, and neither does All factories", () => {
  setup();
  fake.status.factory.repos = ["acme/api"];
  assert.deepEqual(ids(sidebar(), /^sub-/), []);
  fake.status.factory.repos = ["acme/api", "acme/web"];
  fake.shared[PICK] = { all: true };
  assert.deepEqual(ids(sidebar(), /^sub-/), []);
  assert.ok(ids(sidebar(), /^t-/).includes("t-shop-900"));
});

test("Tickets: no repo chips of its own; the sidebar's filter narrows it; All merges every factory with a Factory column", () => {
  const { running } = setup();
  const list = () => { const v = new FactoryList(); v.init({}, cx); return layoutWidths(v.render(), 1400); };
  assert.deepEqual(ids(list(), /^repo-/), []);
  assert.ok(ids(list(), /^row-/).includes(`row-${running[0].id}`));
  fake.shared[REPO] = { "acme-api": "acme/web" };
  const web = ids(list(), /^row-/);
  assert.ok(web.includes(`row-${running[1].id}`) && !web.includes(`row-${running[0].id}`));
  fake.shared[PICK] = { all: true };
  const rows = ids(list(), /^row-/);
  assert.ok(rows.includes("row-shop-900") && rows.includes(`row-acme-api-${running[0].id}`), "every factory, repo filter ignored");
  const [{ n: head }] = find(list(), (n) => n.calls.id?.[0] === "table");
  assert.ok(find(head, (n) => text(n) === "Factory").length > 0);
  assert.deepEqual(ids(list(), /^runs$/), [], "Runs is one factory's");
});

test("menu: under All, only Blueprint is dimmed with a pick-one hint", () => {
  setup();
  const menu = () => { const v = new FactoryMenu(); v.init({}, cx); return layoutWidths(v.render(), 260); };
  assert.deepEqual(ids(menu(), /^pick-one-/), []);
  fake.shared[PICK] = { all: true };
  assert.deepEqual(ids(menu(), /^pick-one-/), ["pick-one-blueprint"]);
});

test("Blueprint and Settings' repo scope under All ask which factory; a button switches to it through the rail's pick", () => {
  setup();
  fake.shared[PICK] = { all: true };
  fake.shared["factory.settings-scope"] = "repo";
  for (const View of [FactoryBlueprint, FactoryConfig]) {
    const v = new View();
    v.init({}, cx);
    const root = layoutWidths(v.render(), 600);
    assert.deepEqual(ids(root, /^pick-/), ["pick-one", "pick-acme-api", "pick-shop"]);
    if (View === FactoryConfig) {
      click(root, "pick-shop");
      assert.equal(fake.shared[PICK], null, "the rail leaves All");
    }
  }
});

test("Metrics: no All factories chip or key of its own", () => {
  setup();
  const v = new FactoryMetrics();
  v.init({}, cx);
  assert.deepEqual(ids(layoutWidths(v.render(), 1000), /^all-factories$/), []);
});
