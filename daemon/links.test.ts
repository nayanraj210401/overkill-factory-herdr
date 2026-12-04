import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, setMeta, setRepo } from "./db.ts";
import { linkedPrs, linkFromPrSync, linkFromToolCalls, linkPr, parsePr, unlinkPr } from "./links.ts";
import { parseToolCalls, recordToolCalls } from "./toolcalls.ts";
import { listEvents } from "./events.ts";
import { buildStatus } from "./status.ts";
import { validateStatus } from "../lib/status.js";

const t0 = "2026-12-01T10:00:00Z", t1 = "2026-12-01T10:01:00Z";

function repoDir(yaml: string) {
  const d = mkdtempSync(join(tmpdir(), "links-repo-"));
  mkdirSync(join(d, ".factory"));
  writeFileSync(join(d, ".factory/factory.yaml"), `name: t\n${yaml}`);
  return d;
}
function setup(lead = "ticket_lead:\n  enabled: on\n") {
  const dir = mkdtempSync(join(tmpdir(), "links-dir-"));
  const db = open(join(dir, "factory.db"));
  setRepo(db, { slug: "a/b", path: repoDir(lead), lead: true });
  db.query("INSERT INTO tickets (id, title, state, stage, updated_at) VALUES (1, 'Wire it', 'running', 'build', ?)").run(t0);
  db.query("INSERT INTO ticket_repos (ticket, repo, lead, branch) VALUES (1, 'a/b', 1, 'factory/1-wire')").run();
  const sync = (prs: any[]) => setMeta(db, "prsync", JSON.stringify({ at: t0, prs, issues: [] }));
  const links = () => linkedPrs(db, 1).map((l) => `${l.target} ${l.by}`);
  const events = () => listEvents(db, { kinds: ["pr-linked"] });
  return { db, dir, sync, links, events };
}
const pr = (over: any = {}) => ({ repo: "a/b", number: 12, branch: "factory/1-wire", ...over });

test("a PR on the ticket's branch links once and emits one pr-linked", () => {
  const { db, sync, links, events } = setup();
  sync([pr(), pr({ number: 13, branch: "other" })]);
  expect(linkFromPrSync(db, t1)).toBe(1);
  expect(linkFromPrSync(db, t1)).toBe(0);
  expect(links()).toEqual(["a/b#12 branch"]);
  expect(events().length).toBe(1);
  expect(events()[0].text).toBe("PR a/b#12 linked (opened from branch factory/1-wire)");
});

test("a gh pr create tool call links a PR in another repo", () => {
  const { db, links, events } = setup();
  const line = (o: any) => JSON.stringify(o);
  const text = [
    line({ type: "assistant", timestamp: t0, message: { content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "gh pr create --repo x/y --title hi" } }] } }),
    line({ type: "user", timestamp: t0, message: { content: [{ type: "tool_result", tool_use_id: "c1", content: "https://github.com/x/y/pull/7\n" }] } }),
    line({ type: "assistant", timestamp: t0, message: { content: [{ type: "tool_use", id: "c2", name: "Bash", input: { command: "gh pr view 3" } }] } }),
    line({ type: "user", timestamp: t0, message: { content: [{ type: "tool_result", tool_use_id: "c2", content: "https://github.com/x/y/pull/3" }] } }),
  ].join("\n");
  recordToolCalls(db, 1, parseToolCalls(text), () => null);
  expect(linkFromToolCalls(db, t1)).toBe(1);
  expect(linkFromToolCalls(db, t1)).toBe(0);
  expect(links()).toEqual(["x/y#7 gh-pr-create"]);
  expect(events().length).toBe(1);
  expect((db.query("SELECT pr_number FROM ticket_repos WHERE ticket = 1").get() as any).pr_number).toBeNull(); // x/y is not a repo of the ticket
});

test("a link is never duplicated, across ways of finding it", () => {
  const { db, links, events } = setup();
  expect(linkPr(db, { ticket: 1, repo: "a/b", number: 5, by: "you", now: t0 })).toBe(true);
  expect(linkPr(db, { ticket: 1, repo: "a/b", number: 5, by: "branch", now: t1 })).toBe(false);
  expect(links()).toEqual(["a/b#5 you"]);
  expect(events().length).toBe(1);
  linkPr(db, { ticket: 1, repo: "a/b", number: 6, by: "you", now: t0 });
  expect(links().length).toBe(2); // N PRs per ticket
});

test("unlink removes a link", () => {
  const { db, links } = setup();
  linkPr(db, { ticket: 1, repo: "a/b", number: 5, by: "you", now: t0 });
  expect(unlinkPr(db, 1, "a/b#5")).toBe(true);
  expect(unlinkPr(db, 1, "a/b#5")).toBe(false);
  expect(links()).toEqual([]);
});

test("an unlinked PR stays unlinked: the branch pass skips it until you link it again", () => {
  const { db, sync, links } = setup();
  sync([pr()]);
  linkFromPrSync(db, t0);
  const [l] = linkedPrs(db, 1);
  unlinkPr(db, 1, l.target, t0);
  expect(linkFromPrSync(db, t0)).toBe(0);
  expect(links()).toEqual([]);
  const { repo, number } = parsePr(l.target)!;
  expect(linkPr(db, { ticket: 1, repo, number, by: "you", now: t0 })).toBe(true);
  expect(links()).toEqual([`${l.target} you`]);
});

test("where the lead is off, the passes link nothing", () => {
  const { db, sync, links } = setup("ticket_lead:\n  enabled: off\n");
  sync([pr()]);
  db.query("INSERT INTO tool_calls (id, ticket, at, tool, input, input_bytes, output_bytes, pr) VALUES ('c', 1, ?, 'Bash', 'gh pr create', 1, 1, 'https://github.com/a/b/pull/9')").run(t0);
  expect(linkFromPrSync(db, t1)).toBe(0);
  expect(linkFromToolCalls(db, t1)).toBe(0);
  expect(links()).toEqual([]);
});

test("pr_number is back-filled only when empty; state is untouched", () => {
  const { db, sync } = setup();
  sync([pr()]);
  linkFromPrSync(db, t1);
  const row = () => db.query("SELECT pr_number, pr_watched FROM ticket_repos WHERE ticket = 1").get() as any;
  expect(row()).toEqual({ pr_number: 12, pr_watched: 1 });
  linkPr(db, { ticket: 1, repo: "a/b", number: 99, by: "you", now: t1 });
  expect(row().pr_number).toBe(12);
  expect((db.query("SELECT state, stage FROM tickets WHERE id = 1").get() as any)).toEqual({ state: "running", stage: "build" });
});

test("status.json carries links and still meets the contract", () => {
  const { db } = setup();
  linkPr(db, { ticket: 1, repo: "a/b", number: 5, by: "you", now: t0 });
  const s: any = buildStatus(db);
  expect(s.tickets[0].links).toEqual([{ kind: "pr", target: "a/b#5", by: "you", at: t0 }]);
  expect(validateStatus(s)).toEqual([]);
});

test("parsePr reads a slug#n or a URL", () => {
  expect(parsePr("a/b#3")).toEqual({ repo: "a/b", number: 3 });
  expect(parsePr("https://github.com/a/b/pull/3")).toEqual({ repo: "a/b", number: 3 });
  expect(parsePr("nope")).toBeNull();
});
