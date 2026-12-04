import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { fakeFor } from "./fake-gpui.mjs";

// The ticket row menu: its items and keys (pure), then the Tickets page end to end against tests/fake-gpui.mjs.
const FAKE = pathToFileURL("tests/fake-gpui.mjs").href;
const LIB = pathToFileURL("lib/").href;
const EMPTY = `data:text/javascript,${encodeURIComponent("export default null;")}`;
registerHooks({
  resolve(spec, ctx, next) {
    if (fakeFor(spec)) return { url: fakeFor(spec), shortCircuit: true };
    if (spec === "./sample.js" || spec === "./sample-reviews.js" || spec === "./sample-prs.js" || spec === "./lib/cli.js") return { url: EMPTY, shortCircuit: true };
    if (spec.startsWith("./lib/") && ctx.parentURL?.includes("/mods/")) return next(new URL(spec.slice(6), LIB).href, ctx);
    return next(spec, ctx);
  },
});

const { fake, cx, layoutWidths, find, text } = await import(FAKE);
const { ticketMenu, menuKey, firstEnabled } = await import("../lib/rowmenu.js");
const { renameAsk } = await import("../lib/actions.js");
const { default: FactoryList } = await import("../mods/factory-list/main.js");

const t = (o) => ({ id: 7, title: "Bump deps", state: "running", where: "local", stage: "build", ...o });
const reasons = (ticket, all) => Object.fromEntries(ticketMenu(ticket, all).map((i) => [i.id, i.reason]));

test("Run on cloud is disabled with a reason when the ticket can't move; Open always works", () => {
  assert.deepEqual(reasons(t()), { open: null, rename: null, ide: null, cloud: null, settle: "is running; pause it first" });
  assert.match(reasons(t({ where: "cloud" })).cloud, /in the cloud already/);
  assert.match(reasons(t({ state: "merged" })).cloud, /merged; only a running ticket/);
  assert.match(reasons(t({ state: "parked" })).cloud, /parked; only a running ticket/);
  assert.deepEqual(reasons(t(), true), { open: null, rename: "Pick a factory first", ide: "Pick a factory first", cloud: "Pick a factory first", settle: "Pick a factory first" });
});

test("Open in IDE needs a started ticket and runs factory open <id>", async () => {
  const { ideAsk } = await import("../lib/actions.js");
  assert.match(reasons(t({ state: "grooming" })).ide, /hasn't started/);
  assert.deepEqual(ideAsk(t()).args, ["open", "7"]);
});

test("Settle is open to a parked or paused ticket, closed to a running, cloud or finished one, and runs factory settle <id>", async () => {
  const { settleAsk } = await import("../lib/actions.js");
  for (const state of ["parked", "paused", "ready"]) assert.equal(reasons(t({ state })).settle, null);
  assert.match(reasons(t()).settle, /is running; pause it first/);
  assert.match(reasons(t({ state: "merged" })).settle, /merged already/);
  assert.match(reasons(t({ state: "paused", where: "cloud" })).settle, /in the cloud/);
  assert.deepEqual(settleAsk(t({ state: "parked" })).args, ["settle", "7"]);
});

test("arrows skip disabled items and wrap, Enter picks an enabled one, Esc closes", () => {
  const items = ticketMenu(t({ state: "merged" })); // open, rename, ide, cloud (disabled), settle (disabled)
  assert.equal(firstEnabled(items), 0);
  assert.deepEqual(menuKey("down", items, 0), { at: 1 });
  assert.deepEqual(menuKey("down", items, 2), { at: 0 });
  assert.deepEqual(menuKey("up", items, 0), { at: 2 });
  assert.deepEqual(menuKey("enter", items, 1), { pick: "rename" });
  assert.deepEqual(menuKey("enter", items.map((i) => ({ ...i, reason: "no" })), 0), {});
  assert.deepEqual(menuKey("escape", items, 1), { close: true });
  assert.equal(menuKey("x", items, 0), null);
});

test("rename asks with the current title and runs factory rename <id> <new title>", () => {
  const a = renameAsk(t());
  assert.deepEqual([a.input.value, a.args], ["Bump deps", ["rename", "7"]]);
});

test("Tickets: right-click a row opens its menu; Rename opens the dialog, Esc closes", () => {
  const s = JSON.parse(readFileSync("fixtures/acme-api/status.json", "utf8"));
  s.source = "daemon";
  fake.status = s;
  fake.shared = {};
  fake.overlays = [];
  const row = s.tickets.find((x) => x.state === "running");
  const v = new FactoryList();
  v.init({}, cx);
  const render = () => layoutWidths(v.render(), 1400);
  const popup = () => find(render(), (n) => n.calls.content).map(({ n }) => n);
  assert.equal(popup().length, 0, "closed until asked");
  const press = { stop_propagation() {}, notify() {} };
  find(render(), (n) => n.calls.id?.[0] === `row-${row.id}`)[0].n.calls.on_mouse_down[1]({}, press);
  const [open] = popup();
  assert.equal(popup().length, 1);
  const menu = open.calls.content[0].node;
  const labels = find(menu, (n) => /^mi-/.test(n.calls.id?.[0] ?? "")).map(({ n }) => text(n.kids[0].node));
  assert.deepEqual(labels, ["Open", "Rename…", "Open in IDE", "Run on cloud", "Settle…"]);
  find(menu, (n) => n.calls.id?.[0] === `mi-${row.id}-rename`)[0].n.calls.on_click[0]({}, press);
  assert.equal(fake.overlays[0].mod, "factory-ask");
  assert.deepEqual(fake.overlays[0].props.args, ["rename", String(row.id)]);
  assert.equal(popup().length, 0, "a pick closes the menu");
  find(render(), (n) => n.calls.id?.[0] === `row-${row.id}`)[0].n.calls.on_mouse_down[1]({}, press);
  menu.calls.on_key_down[0]({ key: "escape" }, press);
  assert.equal(popup().length, 0, "Esc closes");
});
