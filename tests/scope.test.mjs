import { test } from "node:test";
import assert from "node:assert/strict";
import { isAll, needsOne, repoChoices, repoOf, withRepo, inRepo, scopeStatus, pickChoices, mergeReviews } from "../lib/scope.js";

const t = (id, repos) => ({ id, title: `T${id}`, state: "queued", updated_at: "2026-11-21T09:00:00Z", ...(repos ? { repos: repos.map((slug, i) => ({ slug, lead: !i })) } : {}) });
const s = { factory: { name: "acme", repo: "acme/api", repos: ["acme/api", "acme/web"] }, tickets: [t(1), t(2, ["acme/api", "acme/web"]), t(3, ["acme/web"])] };

test("the rail pick is All only with { all: true }", () => {
  assert.equal(isAll({ all: true }), true);
  assert.equal(isAll(null), false);
  assert.equal(isAll(undefined), false);
});

test("Blueprint needs one factory under All; the rest merge or are global (Settings handles its repo scope itself)", () => {
  assert.deepEqual(["blueprint", "tickets", "reviews", "metrics", "config", "home"].map((p) => needsOne(p, true)), [true, false, false, false, false, false]);
  assert.equal(needsOne("blueprint", false), false);
});

test("the repo filter shows only for a factory with more than one repo", () => {
  assert.deepEqual(repoChoices(["a/x"]), []);
  assert.deepEqual(repoChoices(["a/x", "a/y"]), ["a/x", "a/y"]);
  assert.deepEqual(repoChoices(undefined), []);
});

test("the stored repo holds per factory while it is still a repo of it, and never under All", () => {
  const stored = { acme: "acme/web", shop: "shop/gone" };
  assert.equal(repoOf(stored, "acme", s.factory.repos), "acme/web");
  assert.equal(repoOf(stored, "acme", s.factory.repos, true), null);
  assert.equal(repoOf(stored, "shop", ["shop/a", "shop/b"]), null);
  assert.equal(repoOf(stored, "acme", ["acme/web"]), null); // one repo left: no filter
  assert.equal(repoOf(null, "acme", s.factory.repos), null);
});

test("withRepo sets, switches and clears one factory's filter without touching the others", () => {
  assert.deepEqual(withRepo({ shop: "shop/a" }, "acme", "acme/web"), { shop: "shop/a", acme: "acme/web" });
  assert.deepEqual(withRepo({ acme: "acme/web" }, "acme", "acme/api"), { acme: "acme/api" });
  assert.deepEqual(withRepo({ acme: "acme/web", shop: "shop/a" }, "acme", null), { shop: "shop/a" });
});

test("inRepo keeps a ticket in each repo it works in; a one-repo ticket is in the lead", () => {
  assert.deepEqual(inRepo(s, "acme/web").tickets.map((x) => x.id), [2, 3]);
  assert.deepEqual(inRepo(s, "acme/api").tickets.map((x) => x.id), [1, 2]);
  assert.equal(inRepo(s, null), s);
  assert.equal(inRepo(null, "acme/web"), null);
});

test("scopeStatus: every factory merged under All (marked with its factory), else the shown one narrowed", () => {
  const every = [{ factory: { name: "acme" }, tickets: [t(1)] }, { factory: { name: "shop" }, tickets: [t(1)] }];
  const all = scopeStatus({ all: true, s, every, repo: "acme/web" });
  assert.deepEqual(all.tickets.map((x) => [x.factory, x.id]), [["acme", 1], ["shop", 1]]);
  assert.equal(all.factory.name, "*");
  assert.deepEqual(scopeStatus({ all: false, s, every, repo: "acme/web" }).tickets.map((x) => x.id), [2, 3]);
});

test("pickChoices: a button per factory, its repos as the line under it", () => {
  assert.deepEqual(pickChoices([{ name: "acme", repos: ["acme/api", "acme/web"] }, { name: "shop", repos: [] }]), [{ name: "acme", sub: "acme/api · acme/web" }, { name: "shop", sub: "" }]);
});

test("mergeReviews: every factory's PRs in one doc, marked, a shared PR once, null with none", () => {
  const pr = (repo, number) => ({ repo, number });
  const doc = (prs) => ({ prs, low_risk: { gate: "human" } });
  const m = mergeReviews([{ factory: "acme", doc: doc([pr("a/x", 1), pr("a/y", 2)]) }, { factory: "shop", doc: doc([pr("a/y", 2), pr("s/z", 3)]) }, { factory: "none", doc: null }]);
  assert.deepEqual(m.prs.map((p) => [p.factory, p.repo, p.number]), [["acme", "a/x", 1], ["acme", "a/y", 2], ["shop", "s/z", 3]]);
  assert.equal(m.low_risk.gate, "human");
  assert.equal(mergeReviews([{ factory: "a", doc: null }]), null);
  assert.equal(mergeReviews([]), null);
});
