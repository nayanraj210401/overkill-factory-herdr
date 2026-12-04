import { test, expect } from "bun:test";
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, setRepo, setWork } from "./db.ts";
import { sh, startTicket, type Run } from "./runner.ts";
import { watchSessions } from "./cli.ts";
import { leadMerge, readyLine } from "./lead.ts";
import { checkReady } from "./runner.ts";
import { rulesPass } from "./ready.ts";
import { defaultBranches, guardHit, guardSettings, STOPS } from "./guard.ts";

const base = { stops: [...STOPS], roots: ["/work/wt"], cwd: "/work/wt" };
const leadOn = (current: string | null) => ({ ...base, lead: { defaults: defaultBranches("origin/main"), branch: () => current } });
const stopOf = (command: string, g: any) => guardHit("Bash", { command }, g)?.stop ?? null;

test("lead on: pushing a feature branch and opening a PR are allowed; the default branch and merging are not", () => {
  const g = leadOn("feat/x");
  expect(stopOf("git push -u origin feat/x", g)).toBeNull();
  expect(stopOf("git push", g)).toBeNull();
  expect(stopOf("git push origin HEAD", g)).toBeNull();
  expect(stopOf("git push origin feat/x:feat/y", g)).toBeNull();
  expect(stopOf("gh pr create --title t --body b", g)).toBeNull();
  expect(stopOf("git push origin main", g)).toBe("push-to-main");
  expect(stopOf("git push --force-with-lease origin HEAD:master", g)).toBe("push-to-main");
  expect(stopOf("git push origin feat/x:refs/heads/develop", g)).toBe("push-to-main");
  expect(stopOf("git push origin +feat/x:main", g)).toBe("push-to-main");
  expect(stopOf("git push --all", g)).toBe("push-to-main");
  expect(stopOf("gh pr merge 3 --squash", g)).toBe("push-to-main");
});

test("lead on: a push from the default branch itself stops, with or without a refspec", () => {
  const g = leadOn("main");
  expect(stopOf("git push", g)).toBe("push-to-main");
  expect(stopOf("git push origin HEAD", g)).toBe("push-to-main");
  expect(stopOf("git push origin feat/x", g)).toBeNull();
});

test("lead off: every push stops, as before", () => {
  expect(stopOf("git push -u origin feat/x", base)).toBe("push-to-main");
  expect(stopOf("gh pr merge 3", base)).toBe("push-to-main");
});

test("the hook is told whether the lead drives", () => {
  const on = guardSettings({ stops: ["push-to-main"], roots: ["/a"], log: "/l", lead: true })!;
  const off = guardSettings({ stops: ["push-to-main"], roots: ["/a"], log: "/l" })!;
  expect(on).toContain("--lead");
  expect(off).not.toContain("--lead");
  expect(defaultBranches("origin/trunk")).toContain("trunk");
});

function setup(lead: boolean) {
  const repo = mkdtempSync(join(tmpdir(), "repo-"));
  for (const c of [["init", "-q", "-b", "main"], ["config", "user.email", "t@t"], ["config", "user.name", "t"]]) sh(["git", "-C", repo, ...c]);
  cpSync(join(import.meta.dir, "../fixtures/acme-api/.factory"), join(repo, ".factory"), { recursive: true });
  writeFileSync(join(repo, ".factory/factory.yaml"), `name: t\nquality_floor: ["true"]\nticket_lead:\n  enabled: ${lead ? "on" : "off"}\n`);
  sh(["git", "-C", repo, "add", "."]);
  sh(["git", "-C", repo, "commit", "-q", "-m", "init"]);
  const dir = mkdtempSync(join(tmpdir(), "factory-"));
  const db = open(join(dir, "factory.db"));
  setRepo(db, { slug: "acme/api", path: repo, lead: true });
  db.query(`INSERT INTO tickets (id, title, blueprint, updated_at) VALUES (7, 'Wire it', 'feature', '2026-11-21T10:00:00Z')`).run();
  const run: Run = (argv, cwd) => (argv[0] === "hc" ? { code: 0, out: `{"address":"t1"}` } : sh(argv, cwd));
  startTicket(db, { dir, repo, id: 7, run });
  const calls: string[][] = [];
  const gh: Run = (argv, cwd) => { calls.push(argv); return argv[0] === "gh" ? { code: 0, out: "" } : sh(argv, cwd); };
  return { db, dir, repo, p: { dir, db: join(dir, "factory.db"), status: join(dir, "status.json") }, calls, gh };
}

test("lead on: the pr stage never calls tryPr from the tick; lead off it does", () => {
  for (const lead of [true, false]) {
    const t = setup(lead);
    t.db.query("UPDATE tickets SET stage = 'pr', state = 'running'").run();
    t.db.query("UPDATE sessions SET ended_at = '2026-11-21T10:01:00Z'").run();
    t.db.query("UPDATE stages SET ended_at = '2026-11-21T10:01:00Z'").run();
    t.db.query("INSERT INTO stages (ticket, name, started_at) VALUES (7, 'pr', '2026-11-21T10:02:00Z')").run();
    const logs: string[] = [];
    const run: Run = (argv, cwd) => (argv[0] === "gh" || argv[0] === "hc" ? { code: 0, out: "[]" } : sh(argv, cwd));
    watchSessions(t.db, t.p, run, (s) => logs.push(s));
    const touched = (t.db.query("SELECT detail, pr_tries FROM tickets WHERE id = 7").get() as any);
    if (lead) expect(touched.pr_tries).toBe(0);
    else expect(touched.pr_tries + (touched.detail ? 1 : 0) + logs.length).toBeGreaterThan(0);
  }
});

test("lead on: ready is a read-only checklist with an exit-code verdict", () => {
  const t = setup(true);
  const before = JSON.stringify([t.db.query("SELECT * FROM tickets").all(), t.db.query("SELECT * FROM stages").all(), t.db.query("SELECT * FROM ticket_repos").all()]);
  const rules = checkReady(t.db, { dir: t.dir, repo: t.repo, id: 7, run: sh });
  const lines = rules.map(readyLine);
  expect(lines.length).toBeGreaterThan(0);
  for (const l of lines) expect(l).toMatch(/PASS|FAIL|SKIPPED|BROKEN/);
  expect(rulesPass(rules)).toBe(false); // no evidence yet
  expect(JSON.stringify([t.db.query("SELECT * FROM tickets").all(), t.db.query("SELECT * FROM stages").all(), t.db.query("SELECT * FROM ticket_repos").all()])).toBe(before);
});

test("lead on: merge is gh pr merge of the ticket's PRs", () => {
  const t = setup(true);
  setWork(t.db, 7, { pr_number: 12 }, "acme/api");
  const r = leadMerge(t.db, { repo: t.repo, id: 7, run: t.gh });
  expect(t.calls).toEqual([["gh", "pr", "merge", "12", "--squash"]]);
  expect(r.merged.map((m) => m.slug)).toEqual(["acme/api#12"]);
  expect(r.failed).toBeUndefined();
});

test("lead on: a failing gh pr merge is reported and nothing is recorded as merged", () => {
  const t = setup(true);
  setWork(t.db, 7, { pr_number: 12 }, "acme/api");
  const r = leadMerge(t.db, { repo: t.repo, id: 7, run: () => ({ code: 1, out: "not mergeable" }) });
  expect(r.failed).toContain("not mergeable");
  expect(r.merged).toEqual([]);
});
