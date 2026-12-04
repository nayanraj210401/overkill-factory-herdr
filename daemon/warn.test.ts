import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, setRepo } from "./db.ts";
import { listEvents } from "./events.ts";
import { parseShare, warnAt, warnBudgets, warnPlan } from "./warn.ts";

const t0 = "2026-11-30T10:00:00Z", t1 = "2026-11-30T10:05:00Z";

function setup(yaml = "") {
  const repo = mkdtempSync(join(tmpdir(), "warn-repo-"));
  mkdirSync(join(repo, ".factory"));
  writeFileSync(join(repo, ".factory/factory.yaml"), `name: t\n${yaml}`);
  const dir = mkdtempSync(join(tmpdir(), "warn-dir-"));
  const db = open(join(dir, "factory.db"));
  setRepo(db, { slug: "a/b", path: repo, lead: true });
  db.query("INSERT INTO tickets (id, title, state, stage, updated_at, budget_in, budget_out, tokens_in, tokens_out) VALUES (12, 'Wire it', 'running', 'build', ?, 500000, 50000, 100000, 10000)").run(t0);
  const spend = (i: number, o: number) => db.query("UPDATE tickets SET tokens_in = ?, tokens_out = ? WHERE id = 12").run(i, o);
  const plan = (five: number, resets: string) => {
    const file = join(dir, "plan.json");
    writeFileSync(file, JSON.stringify({ at: t0, five_hour: { used: five, resets_at: resets }, seven_day: null }));
    return file;
  };
  return { db, repo, spend, plan };
}
const kinds = (db: any, k: string) => listEvents(db, { kinds: [k as any] });

test("a ticket below warn_at gets no event; crossing emits once, with the numbers", () => {
  const { db, repo, spend } = setup();
  expect(warnBudgets(db, { repo, now: t0 })).toEqual([]);
  spend(410_000, 41_000);
  expect(warnBudgets(db, { repo, now: t0 })).toEqual([12]);
  const e = kinds(db, "budget-80");
  expect(e).toHaveLength(1);
  expect(e[0]).toMatchObject({ ticket: 12, text: "#12 used 82% of its budget (410k/500k in, 41k/50k out)" });
  expect(warnBudgets(db, { repo, now: t1 })).toEqual([]);
  spend(450_000, 45_000);
  warnBudgets(db, { repo, now: t1 });
  expect(kinds(db, "budget-80")).toHaveLength(1);
});

test("output alone can cross, and raising the budget re-arms the warning", () => {
  const { db, repo, spend } = setup();
  spend(10_000, 45_000);
  expect(warnBudgets(db, { repo, now: t0 })).toEqual([12]);
  db.query("UPDATE tickets SET budget_out = 100000 WHERE id = 12").run();
  expect(warnBudgets(db, { repo, now: t1 })).toEqual([]);
  spend(10_000, 85_000);
  expect(warnBudgets(db, { repo, now: t1 })).toEqual([12]);
  expect(kinds(db, "budget-80")).toHaveLength(2);
});

test("a warn_at in factory.yaml moves the line", () => {
  const { db, repo, spend } = setup("budget:\n  warn_at: 50%\n");
  spend(260_000, 1000);
  expect(warnBudgets(db, { repo, now: t0 })).toEqual([12]);
});

test("a plan window crossing emits one ticketless event per window, and a new reset re-arms", () => {
  const { db, repo, plan } = setup();
  const resets = "2026-11-30T14:30:00Z";
  expect(warnPlan(db, { repo, now: t0, file: plan(0.7, resets) })).toEqual([]);
  expect(warnPlan(db, { repo, now: t0, file: plan(0.84, resets) })).toEqual(["5h"]);
  const e = kinds(db, "plan-window-80");
  expect(e).toHaveLength(1);
  expect(e[0].ticket).toBeNull();
  expect(e[0].text).toMatch(/^5h plan window at 84%, resets \d\d:\d\d$/);
  expect(warnPlan(db, { repo, now: t1, file: plan(0.9, resets) })).toEqual([]);
  expect(warnPlan(db, { repo, now: "2026-11-30T15:00:00Z", file: plan(0.85, "2026-11-30T19:30:00Z") })).toEqual(["5h"]);
  expect(kinds(db, "plan-window-80")).toHaveLength(2);
});

test("a window that has already reset is not warned about", () => {
  const { db, repo, plan } = setup();
  expect(warnPlan(db, { repo, now: "2026-11-30T15:00:00Z", file: plan(0.95, "2026-11-30T14:30:00Z") })).toEqual([]);
});

test("warn_at reads 0.8, 80%, \"80%\" and defaults to 0.8", () => {
  expect(parseShare(0.8)).toBe(0.8);
  expect(parseShare("80%")).toBe(0.8);
  expect(parseShare(80)).toBe(0.8);
  expect(parseShare(undefined)).toBe(0.8);
  expect(parseShare("junk")).toBe(0.8);
  const { repo } = setup("budget:\n  warn_at: 90%\nplan:\n  warn_at: 0.6\n");
  expect(warnAt(repo, "budget")).toBeCloseTo(0.9);
  expect(warnAt(repo, "plan")).toBeCloseTo(0.6);
  expect(warnAt(setup().repo, "plan")).toBe(0.8);
});
