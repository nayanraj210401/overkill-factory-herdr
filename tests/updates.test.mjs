import { test } from "node:test";
import assert from "node:assert/strict";
import { newer, parseCheck, factoryState, herdrState, herdrNotes, summary, checkLabel, installedRows, behindCommits, NO_UPDATES, UPDATE_ASK } from "../lib/updates.js";

const f = { build: { commit: "e901ef6", date: "2026-11-28T10:00:00Z" }, schema: 14 };

test("newer compares dotted versions numerically", () => {
  assert.equal(newer("0.10.0", "0.9.2"), true);
  assert.equal(newer("0.9.2", "0.9.2"), false);
  assert.equal(newer("0.9", "0.9.1"), false);
});

test("parseCheck: a check, or the CLI's error without its prefix", () => {
  const ok = { commit: "abc1234", upToDate: false, behind: 2, commits: [] };
  assert.deepEqual(parseCheck({ code: 0, stdout: `${JSON.stringify(ok)}\n` }), ok);
  assert.deepEqual(parseCheck({ code: 1, stderr: "factory: no git remote" }), { error: "no git remote" });
  assert.match(parseCheck({ code: 0, stdout: "not json" }).error, /not json/);
  assert.deepEqual(parseCheck({ code: 0, stdout: "{}" }), { error: "{}" });
});

test("the factory half: not checked, busy, up to date, behind (singular and plural), error", () => {
  assert.equal(factoryState({ f, result: null, busy: false }).text, "not checked");
  assert.equal(factoryState({ f: null, result: null, busy: false }).text, "no factory yet");
  assert.equal(factoryState({ f, result: null, busy: true }).busy, true);
  assert.equal(factoryState({ f, result: { commit: "e901ef6", upToDate: true }, busy: false }).text, "up to date");
  const one = factoryState({ f, result: { commit: "e901ef6", upToDate: false, behind: 1 }, busy: false });
  assert.deepEqual([one.text, one.behind], ["1 commit behind", 1]);
  assert.equal(factoryState({ f, result: { commit: "e901ef6", upToDate: false, behind: 2 }, busy: false }).text, "2 commits behind");
  const bad = factoryState({ f, result: { error: "boom" }, busy: false });
  assert.deepEqual([bad.text, bad.error, bad.behind, bad.commit], ["boom", true, 0, "e901ef6"]);
});

test("the Herdr half: each state, and a source build has no check", () => {
  const u = (o) => ({ ...NO_UPDATES, app: { ...NO_UPDATES.app, version: "0.9.2" }, ...o });
  assert.equal(herdrState(u({})).text, "never checked");
  assert.equal(herdrState(u({ checks: false })).text, "checks are off for this build");
  assert.equal(herdrState(u({ checked: 1 })).text, "up to date");
  assert.equal(herdrState(u({ checking: true })).text, "checking…");
  assert.equal(herdrState(u({ app: { version: "0.9.3", ready: true, updates: true } })).text, "0.9.3 ready — restart to update");
  const src = herdrState(u({ app: { version: "0.9.2", ready: null, updates: false } }));
  assert.deepEqual([src.source, src.text], [true, "build from source — never updates"]);
});

test("herdr notes: only versions newer than the app, headline first", () => {
  const u = { ...NO_UPDATES, app: { version: "0.9.2", ready: null, updates: true }, notes: [{ version: "0.9.1" }, { version: "0.9.3", items: [{ headline: "Faster" }] }, { version: "0.9.4" }] };
  assert.deepEqual(herdrNotes(u), ["Faster", "0.9.4"]);
});

test("the bar's line and button follow both checks", () => {
  const hs = herdrState({ ...NO_UPDATES, app: { version: "0.9.2", ready: null, updates: true } });
  const idle = factoryState({ f, result: null, busy: false });
  assert.equal(summary(idle, hs), "Factory e901ef6 · not checked · Herdr 0.9.2 · never checked");
  assert.equal(checkLabel(idle, hs), "Check for updates");
  const behind = factoryState({ f, result: { commit: "e901ef6", upToDate: false, behind: 2 }, busy: false });
  assert.equal(summary(behind, hs), "Factory e901ef6 · 2 commits behind · Herdr 0.9.2 · never checked");
  assert.equal(checkLabel(behind, hs), "Check again");
  assert.equal(checkLabel(idle, { ...hs, checked: true }), "Check again");
});

test("installed rows and the commits list match the old popup", () => {
  const u = { ...NO_UPDATES, app: { version: "0.9.2", ready: true, updates: true }, core: { version: "0.9.2", managed: "Herdr", ready: null, error: null } };
  const rows = installedRows(f, u);
  assert.match(rows[0][1], /^e901ef6 · \w{3} \d+ · schema 14$/);
  assert.deepEqual(rows.slice(1), [["Herdr", "0.9.2 · ready to restart"], ["herdr-core", "0.9.2 · managed by Herdr"]]);
  assert.deepEqual(installedRows(null, NO_UPDATES), [["Factory", "no factory yet"], ["Herdr", "?"], ["herdr-core", "not found"]]);
  const commits = [1, 2, 3, 4].map((n) => ({ short: `c${n}`, subject: `s${n}` }));
  assert.deepEqual(behindCommits({ commits }), ["c1 s1", "c2 s2", "c3 s3"]);
});

test("the update runs `update --run --json` behind the confirm", () => {
  assert.deepEqual(UPDATE_ASK.args, ["update", "--run", "--json"]);
  assert.equal(UPDATE_ASK.confirm, "Update");
});
