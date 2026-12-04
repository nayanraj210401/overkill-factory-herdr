import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, setRepo } from "./db.ts";
import { linkPr } from "./links.ts";
import { listEvents } from "./events.ts";
import { observePrs, watchPrs } from "./watch.ts";
import type { Run } from "./runner.ts";

const t = (m: number) => `2026-12-01T10:${String(m).padStart(2, "0")}:00Z`;

// A ticket mid-build with PR #42 linked; gh answers from `views` (one per PR number).
function setup(lead: boolean) {
  const repo = mkdtempSync(join(tmpdir(), "obs-repo-"));
  mkdirSync(join(repo, ".factory"));
  writeFileSync(join(repo, ".factory/factory.yaml"), `name: t\nquality_floor: ["true"]\n${lead ? "ticket_lead:\n  enabled: on\n" : ""}`);
  const dir = mkdtempSync(join(tmpdir(), "obs-dir-"));
  const db = open(join(dir, "factory.db"));
  setRepo(db, { slug: "acme/api", path: repo, lead: true });
  db.query("INSERT INTO tickets (id, title, blueprint, state, stage, updated_at) VALUES (7, 'Rate-limit', 'chore', 'running', 'build', ?)").run(t(0));
  db.query("INSERT INTO ticket_repos (ticket, repo, lead, pr_number, pr_watched) VALUES (7, 'acme/api', 1, 42, 1)").run();
  const views: Record<number, any> = { 42: { state: "OPEN", comments: [], reviews: [], statusCheckRollup: [] } };
  const inline: Record<number, any[]> = {};
  const run: Run = (argv) => {
    if (argv[0] !== "gh") return { code: 1, out: "" }; // no model, no git
    if (argv[1] === "api") return { code: 0, out: JSON.stringify(inline[Number(argv[2].match(/pulls\/(\d+)/)![1])] ?? []) };
    if (argv[2] === "view") return { code: 0, out: JSON.stringify(views[Number(argv[3])]) };
    return { code: 0, out: "" };
  };
  const observe = (now: string) => observePrs(db, { dir, repo, run, now, log: (m) => { throw new Error(m); } });
  const ticket = () => db.query("SELECT * FROM tickets WHERE id = 7").get() as any;
  const kinds = (kind: string) => listEvents(db, { ticket: 7, kinds: [kind as any] });
  return { db, dir, repo, run, views, inline, observe, ticket, kinds };
}
const red = (...names: string[]) => ({ state: "OPEN", comments: [], reviews: [], statusCheckRollup: names.map((name) => ({ name, conclusion: "FAILURE" })) });

test("red CI: one pr-ci-red over two polls, the ticket stays put, the row shows the CI", () => {
  const s = setup(true);
  linkPr(s.db, { ticket: 7, repo: "acme/api", number: 42, by: "branch", now: t(0) });
  s.views[42] = red("tests");
  s.observe(t(1));
  s.observe(t(2));
  const ev = s.kinds("pr-ci-red");
  expect(ev.length).toBe(1);
  expect(ev[0].text).toContain("failing tests");
  expect(ev[0].text).toContain("--log-failed");
  expect(s.ticket()).toMatchObject({ state: "running", stage: "build" });
  expect(s.db.query("SELECT pr_ci, pr_ci_fail, pr_state FROM ticket_repos WHERE ticket = 7").get()).toEqual({ pr_ci: "fail", pr_ci_fail: "tests", pr_state: "open" });
  // A different failure set is news again.
  s.views[42] = red("tests", "lint");
  s.observe(t(3));
  expect(s.kinds("pr-ci-red").length).toBe(2);
});

test("a conflict: one pr-conflict per episode, no park, no stage move", () => {
  const s = setup(true);
  linkPr(s.db, { ticket: 7, repo: "acme/api", number: 42, by: "branch", now: t(0) });
  s.views[42] = { ...s.views[42], mergeable: "CONFLICTING" };
  s.observe(t(1));
  s.observe(t(2));
  expect(s.kinds("pr-conflict").length).toBe(1);
  expect(s.kinds("pr-conflict")[0].text).toContain("acme/api#42");
  expect(s.ticket()).toMatchObject({ state: "running", stage: "build" });
  expect(s.db.query("SELECT COUNT(*) AS n FROM ticket_events WHERE kind = 'conflict'").get()).toEqual({ n: 0 });
  s.views[42] = { ...s.views[42], mergeable: "MERGEABLE" };
  s.observe(t(3));
  s.views[42] = { ...s.views[42], mergeable: "CONFLICTING" };
  s.observe(t(4));
  expect(s.kinds("pr-conflict").length).toBe(2);
});

test("new review comments: a pr-comments event with the brief file; no send-back, no park", () => {
  const s = setup(true);
  linkPr(s.db, { ticket: 7, repo: "acme/api", number: 42, by: "branch", now: t(0) });
  s.views[42] = { ...s.views[42], comments: [
    { id: 1, author: { login: "sam" }, body: "Why 5 tries?", createdAt: t(1) },
    { id: 2, author: { login: "pat" }, body: "done\n\n<!-- factory -->", createdAt: t(2) },
  ] };
  s.inline[42] = [{ id: 50, user: { login: "sam" }, body: "Key on user id", path: "src/limit.ts", line: 12, created_at: t(3) }];
  s.observe(t(5));
  const ev = s.kinds("pr-comments");
  expect(ev.length).toBe(1);
  expect(ev[0].text).toContain("2 new review comments on acme/api#42");
  const brief = ev[0].text.match(/Brief: (\S+\.md)\./)![1];
  expect(readFileSync(brief, "utf8")).toContain("Review round 1");
  expect(s.ticket()).toMatchObject({ state: "running", stage: "build" });
  s.observe(t(6)); // the same comments are not news
  expect(s.kinds("pr-comments").length).toBe(1);
});

test("every linked PR merged settles the ticket as merged; one still open does not", () => {
  const s = setup(true);
  linkPr(s.db, { ticket: 7, repo: "acme/api", number: 42, by: "branch", now: t(0) });
  linkPr(s.db, { ticket: 7, repo: "acme/web", number: 9, by: "you", now: t(0) });
  s.views[9] = { state: "OPEN", comments: [], reviews: [], statusCheckRollup: [] };
  s.views[42] = { state: "MERGED", comments: [], reviews: [], statusCheckRollup: [] };
  s.observe(t(1));
  expect(s.ticket().state).toBe("running");
  expect(s.kinds("pr-merged").length).toBe(1);
  s.views[9] = { state: "MERGED", comments: [], reviews: [], statusCheckRollup: [] };
  s.observe(t(2));
  expect(s.ticket().state).toBe("merged");
  expect(s.kinds("pr-merged").length).toBe(2);
  expect(s.db.query("SELECT who, why FROM decisions ORDER BY id DESC").get()).toEqual({ who: "daemon", why: "on GitHub" });
});

test("a closed PR changes nothing: no event, the ticket stays open", () => {
  const s = setup(true);
  linkPr(s.db, { ticket: 7, repo: "acme/api", number: 42, by: "branch", now: t(0) });
  s.views[42] = { state: "CLOSED", comments: [], reviews: [], statusCheckRollup: [] };
  expect(s.observe(t(1))).toEqual([]);
  expect(s.ticket().state).toBe("running");
  expect(s.db.query("SELECT pr_state FROM ticket_repos WHERE ticket = 7").get()).toEqual({ pr_state: "closed" });
});

test("lead off: observePrs reads nothing; lead on: watchPrs leaves the ticket alone", () => {
  const off = setup(false);
  off.views[42] = red("tests");
  off.db.query("INSERT INTO ticket_links (ticket, kind, target, by, at) VALUES (7, 'pr', 'acme/api#42', 'you', ?)").run(t(0));
  expect(off.observe(t(1))).toEqual([]);
  expect(off.kinds("pr-ci-red").length).toBe(0);
  const on = setup(true);
  on.db.query("UPDATE tickets SET state = 'ready' WHERE id = 7").run();
  on.views[42] = { state: "MERGED", comments: [], reviews: [], statusCheckRollup: [] };
  expect(watchPrs(on.db, { dir: on.dir, repo: on.repo, me: "pat", run: on.run, now: t(1) })).toEqual([]);
  expect(on.ticket().state).toBe("ready");
});
