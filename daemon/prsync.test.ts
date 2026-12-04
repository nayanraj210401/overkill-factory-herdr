import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, setRepo, setWork } from "./db.ts";
import { buildStatus } from "./status.ts";
import { syncPrs } from "./prsync.ts";
import { validateStatus } from "../lib/status.js";

const pr = (number: number, author: string, branch: string) => ({ number, title: `PR ${number}`, url: `https://github.com/acme/api/pull/${number}`, author: { login: author },
  headRefName: branch, labels: [], statusCheckRollup: [{ name: "t", state: "SUCCESS" }], additions: 5, deletions: 1, changedFiles: 2, updatedAt: "2026-11-29T00:00:00Z" });

test("the sync keeps your PRs and assigned issues, links them to tickets, and a failing gh keeps the last rows", () => {
  const db = open(join(mkdtempSync(join(tmpdir(), "prsync-")), "factory.db"));
  setRepo(db, { slug: "acme/api", path: "/src/api", lead: true });
  db.query("INSERT INTO tickets (id, title, state, updated_at) VALUES (1, 'Slugify', 'running', '2026-11-21T00:00:00Z')").run();
  setWork(db, 1, { pr_number: 5, branch: "factory/1-slugify", worktree: "/w/1" });
  let down = false;
  const run = (argv: string[]) => {
    if (down) return { code: 1, out: "boom" };
    const s = argv.join(" ");
    if (s.startsWith("gh api user")) return { code: 0, out: "me\n" };
    if (s.startsWith("gh pr list")) return { code: 0, out: JSON.stringify([pr(5, "me", "factory/1-slugify"), pr(6, "other", "feature/x"), pr(7, "me", "mine")]) };
    return { code: 0, out: JSON.stringify([{ number: 3, title: "Bug", url: "https://github.com/acme/api/issues/3", labels: [{ name: "bug" }], updatedAt: "2026-11-28T00:00:00Z" }]) };
  };
  syncPrs(db, { repos: [{ slug: "acme/api" }], run, now: "2026-11-29T00:00:00Z" });
  const s = buildStatus(db);
  expect(validateStatus(s)).toEqual([]);
  expect(s.prs!.map((p: any) => [p.number, p.ticket, p.worktree])).toEqual([[5, 1, "/w/1"], [7, null, null]]);
  expect(s.issues!.map((i: any) => [i.number, i.labels])).toEqual([[3, ["bug"]]]);
  down = true;
  syncPrs(db, { repos: [{ slug: "acme/api" }], run, now: "2026-11-29T00:01:00Z" });
  expect(buildStatus(db).prs!.length).toBe(2);
});
