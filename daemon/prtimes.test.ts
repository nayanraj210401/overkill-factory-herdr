import { agentlessPr } from "./test-env.ts";
import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, setRepo } from "./db.ts";
import { linkPr } from "./links.ts";
import { observePrs, watchPrs } from "./watch.ts";
import { buildMetrics } from "./metrics.ts";
import { backfillPrTimes, storePrTimes } from "./prtimes.ts";
import type { Run } from "./runner.ts";

void agentlessPr;
const now = new Date("2026-11-21T12:00:00Z");
const at = (h: number) => new Date(now.getTime() - h * 3600e3).toISOString();
const db0 = () => open(join(mkdtempSync(join(tmpdir(), "prtimes-")), "factory.db"));
const ticket = (db: ReturnType<typeof open>, id: number, began: number, bp = "feature") => {
  db.query("INSERT INTO tickets (id, title, blueprint, state, updated_at) VALUES (?, 'x', ?, 'ready', ?)").run(id, bp, at(0));
  db.query("INSERT INTO stages (ticket, name, started_at) VALUES (?, 'Spec', ?)").run(id, at(began));
};
const pr = (db: ReturnType<typeof open>, repo: string, number: number, t: number, created: number, merged: number | null) =>
  storePrTimes(db, { repo, number, ticket: t, createdAt: at(created), mergedAt: merged == null ? "0001-01-01T00:00:00Z" : at(merged), closedAt: merged == null ? null : at(merged) });
const m7 = (db: ReturnType<typeof open>) => (buildMetrics(db, now).ranges as any)["7"];

test("a PR merged on GitHub, with no decision string, counts with GitHub's times", () => {
  const db = db0();
  ticket(db, 1, 10);
  pr(db, "acme/api", 5, 1, 9, 5); // 1h to PR, 4h PR to merge, 5h in all
  const r = m7(db);
  expect(r.prs_opened).toBe(1);
  expect(r.prs_merged).toBe(1);
  expect(r.cycle).toEqual({ pickup_to_pr_min: 60, pr_to_merge_min: 240, pickup_to_merge_min: 300 });
  expect(r.headline.time_to_pr_min[0]).toBe(60);
});

test("a multi-PR ticket is merged only when every PR is; one closed unmerged does not hold it", () => {
  const db = db0();
  ticket(db, 1, 10);
  pr(db, "acme/api", 5, 1, 9, 6);
  pr(db, "acme/web", 8, 1, 9, null);
  expect(m7(db).prs_merged).toBe(0);
  expect(m7(db).prs_opened).toBe(1); // a ticket opens its PR once
  pr(db, "acme/web", 8, 1, 9, 3);
  const r = m7(db);
  expect(r.prs_merged).toBe(1);
  expect(r.cycle.pickup_to_merge_min).toBe(420); // the last PR's merge, 7h after the start
  db.query("UPDATE pr_times SET merged_at = NULL, closed_at = ? WHERE number = 8").run(at(3));
  expect(m7(db).prs_merged).toBe(1); // closed unmerged, the other merged
});

test("decision-string history counts after the backfill, as before; GitHub's times overwrite it", () => {
  const db = db0();
  setRepo(db, { slug: "acme/api", path: "/tmp", lead: true });
  ticket(db, 1, 10);
  db.query("INSERT INTO ticket_repos (ticket, repo, lead, pr_number) VALUES (1, 'acme/api', 1, 41)").run();
  db.query("INSERT INTO decisions (ticket, who, what, at) VALUES (1, 'daemon', 'opened PR #41', ?)").run(at(9));
  db.query("INSERT INTO decisions (ticket, who, what, at) VALUES (1, 'you', 'merged PR #41', ?)").run(at(5));
  backfillPrTimes(db);
  backfillPrTimes(db); // idempotent
  expect(db.query("SELECT COUNT(*) AS n FROM pr_times").get()).toEqual({ n: 1 });
  let r = m7(db);
  expect([r.prs_opened, r.prs_merged]).toEqual([1, 1]);
  expect(r.cycle).toEqual({ pickup_to_pr_min: 60, pr_to_merge_min: 240, pickup_to_merge_min: 300 });
  pr(db, "acme/api", 41, 1, 9.5, 4); // GitHub's own times
  backfillPrTimes(db);
  r = m7(db);
  expect(r.cycle).toEqual({ pickup_to_pr_min: 30, pr_to_merge_min: 330, pickup_to_merge_min: 360 });
});

test("the factory's own tickets stay out", () => {
  const db = db0();
  ticket(db, 1, 10, "factory");
  pr(db, "acme/api", 5, 1, 9, 5);
  expect([m7(db).prs_opened, m7(db).prs_merged]).toEqual([0, 0]);
});

const t = (m: number) => `2026-11-21T11:${String(m).padStart(2, "0")}:00Z`;
function watched(lead: boolean) {
  const repo = mkdtempSync(join(tmpdir(), "prt-repo-"));
  mkdirSync(join(repo, ".factory"));
  writeFileSync(join(repo, ".factory/factory.yaml"), `name: t\nquality_floor: ["true"]\n${lead ? "ticket_lead:\n  enabled: on\n" : ""}`);
  const dir = mkdtempSync(join(tmpdir(), "prt-dir-"));
  const db = open(join(dir, "factory.db"));
  setRepo(db, { slug: "acme/api", path: repo, lead: true });
  db.query("INSERT INTO tickets (id, title, blueprint, state, stage, updated_at) VALUES (7, 'x', 'chore', ?, 'build', ?)").run(lead ? "running" : "ready", t(0));
  db.query("INSERT INTO ticket_repos (ticket, repo, lead, pr_number, pr_watched) VALUES (7, 'acme/api', 1, 42, 1)").run();
  let view: any = { state: "OPEN", comments: [], reviews: [], statusCheckRollup: [], createdAt: "2026-11-21T09:00:00Z", mergedAt: null, closedAt: null };
  const run: Run = (argv) => (argv[0] !== "gh" ? { code: 1, out: "" } : argv[1] === "api" ? { code: 0, out: "[]" } : argv[2] === "view" ? { code: 0, out: JSON.stringify(view) } : { code: 0, out: "" });
  return { db, dir, repo, run, set: (v: any) => (view = { ...view, ...v }), row: () => db.query("SELECT repo, number, ticket, created_at, merged_at, closed_at FROM pr_times").all() };
}

test("watchPrs (lead off) stores GitHub's createdAt and the year-1 'not merged' as null", () => {
  const s = watched(false);
  s.set({ mergedAt: "0001-01-01T00:00:00Z" });
  watchPrs(s.db, { dir: s.dir, repo: s.repo, me: "pat", run: s.run, now: t(1), log: () => {} });
  expect(s.row()).toEqual([{ repo: "acme/api", number: 42, ticket: 7, created_at: "2026-11-21T09:00:00Z", merged_at: null, closed_at: null }]);
});

test("observePrs (lead on) stores createdAt and mergedAt of a linked PR", () => {
  const s = watched(true);
  linkPr(s.db, { ticket: 7, repo: "acme/api", number: 42, by: "branch", now: t(0) });
  s.set({ state: "MERGED", mergedAt: "2026-11-21T10:30:00Z", closedAt: "2026-11-21T10:30:00Z" });
  observePrs(s.db, { dir: s.dir, repo: s.repo, run: s.run, now: t(2) });
  expect(s.row()).toEqual([{ repo: "acme/api", number: 42, ticket: 7, created_at: "2026-11-21T09:00:00Z", merged_at: "2026-11-21T10:30:00Z", closed_at: "2026-11-21T10:30:00Z" }]);
});
