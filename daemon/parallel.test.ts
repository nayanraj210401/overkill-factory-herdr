import { test, expect } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, setRepo } from "./db.ts";
import { advance, override, pause, resume, sh, startTicket, type Run } from "./runner.ts";
import { recordVerdict } from "./ready.ts";
import { gateWarnings, validateFile } from "./validate.ts";

// implement, then holdout and review side by side, then the pr writer.
const FAN = `name: fan
start: implement
stages:
  implement: { step: build, next: [checks] }
  checks:    { parallel: [holdout, review], next: [pr], on_fail: implement }
  holdout:   { step: holdout }
  review:    { step: review }
  pr:        { step: write-pr, next: [merge] }
  merge:     { step: merge, next: [end] }
`;

function setup(blueprint = FAN) {
  const repo = mkdtempSync(join(tmpdir(), "repo-"));
  for (const c of [["init", "-q", "-b", "main"], ["config", "user.email", "t@t"], ["config", "user.name", "t"]]) sh(["git", "-C", repo, ...c]);
  cpSync(join(import.meta.dir, "../fixtures/acme-api/.factory"), join(repo, ".factory"), { recursive: true });
  writeFileSync(join(repo, ".factory/factory.yaml"), `name: t\nquality_floor: ["true"]\n`);
  writeFileSync(join(repo, ".factory/blueprints/fan.yaml"), blueprint);
  sh(["git", "-C", repo, "add", "."]);
  sh(["git", "-C", repo, "commit", "-q", "-m", "init"]);
  const dir = mkdtempSync(join(tmpdir(), "factory-"));
  const db = open(join(dir, "factory.db"));
  setRepo(db, { slug: "acme/api", path: repo, lead: true });
  let n = 0;
  const started: { stage: string; env: string[] }[] = [];
  const run: Run = (argv, cwd) => {
    if (argv[0] !== "hc") return sh(argv, cwd);
    if (argv[1] === "run") started.push({ stage: argv.find((a) => a.startsWith("factory.stage="))!.split("=")[1], env: argv.filter((a) => a.startsWith("FACTORY_")) });
    return { code: 0, out: `{"address":"t${++n}"}` };
  };
  db.query(`INSERT INTO tickets (id, title, blueprint, updated_at) VALUES (7, 'Wire it', 'fan', '2026-11-21T10:00:00Z')`).run();
  startTicket(db, { dir, repo, id: 7, run });
  const step = (branch?: string, failed?: string) => advance(db, { dir, repo, id: 7, run, branch, failed });
  const ticket = () => db.query("SELECT state, stage, retries, needs_text FROM ticket_lead WHERE id = 7").get() as any;
  const openSessions = () => (db.query("SELECT stage FROM sessions WHERE ticket = 7 AND ended_at IS NULL ORDER BY id").all() as { stage: string }[]).map((s) => s.stage);
  const verdict = (stage: string, kind: "holdout" | "review", result: "PASS" | "FAIL", detail: string | null = null) =>
    recordVerdict(db, { id: 7, kind, result, detail, now: new Date().toISOString(), stage });
  return { db, dir, repo, run, step, ticket, openSessions, verdict, started };
}

test("a group starts every branch at once and moves on when the last one passes", () => {
  const { step, ticket, openSessions, verdict, started } = setup();
  expect(step()).toMatchObject({ stage: "checks", terminal: "t2" }); // implement done
  expect(started.map((s) => s.stage)).toEqual(["implement", "holdout", "review"]);
  expect(started[1].env).toContain("FACTORY_STAGE=holdout"); // each branch's session knows its branch
  expect(started[0].env.some((e) => e.startsWith("FACTORY_STAGE="))).toBe(false);
  expect(ticket()).toMatchObject({ state: "running", stage: "checks" });
  expect(openSessions()).toEqual(["holdout", "review"]);

  // Verdicts land on their own branch's session, whichever started last.
  verdict("holdout", "holdout", "PASS");
  verdict("review", "review", "PASS");
  expect(step("review")).toMatchObject({ waiting: true, stage: "checks", branch: "review", left: 1 });
  expect(openSessions()).toEqual(["holdout"]);
  expect(ticket().stage).toBe("checks");
  expect(step("holdout")).toMatchObject({ stage: "pr" });
  expect(started.map((s) => s.stage)).toEqual(["implement", "holdout", "review", "pr"]);
});

test("a failing branch waits for the others, then the group takes on_fail once with every failure", () => {
  const { step, ticket, verdict, dir, openSessions } = setup();
  step();
  verdict("review", "review", "FAIL", "the limit key is the raw email");
  expect(step("review")).toMatchObject({ waiting: true, left: 1 });
  expect(ticket().stage).toBe("checks"); // holdout still runs
  verdict("holdout", "holdout", "FAIL", "429 never sent");
  expect(step("holdout")).toMatchObject({ stage: "implement" });
  expect(ticket()).toMatchObject({ stage: "implement", retries: 1 });
  expect(openSessions()).toEqual(["implement"]);
  const review = readFileSync(join(dir, "tickets/7/REVIEW.md"), "utf8");
  expect(review).toContain("- the limit key is the raw email");
  expect(review).toContain("- 429 never sent");
  // The group runs again in full after the fix.
  expect(step()).toMatchObject({ stage: "checks" });
  expect(openSessions()).toEqual(["holdout", "review"]);
});

test("stage-done with no branch named picks the only one left, and refuses when two run", () => {
  const { step, verdict } = setup();
  step();
  expect(() => step()).toThrow(/runs holdout, review in parallel/);
  verdict("review", "review", "PASS");
  step("review");
  expect(() => step("review")).toThrow(/review isn't running in checks/);
  verdict("holdout", "holdout", "PASS");
  expect(step()).toMatchObject({ stage: "pr" });
});

test("pause and resume start every branch of the group again", () => {
  const { db, dir, repo, run, step, verdict, openSessions, ticket } = setup();
  step();
  verdict("review", "review", "PASS");
  step("review");
  pause(db, { id: 7, run });
  expect(openSessions()).toEqual([]);
  resume(db, { dir, repo, id: 7, run });
  expect(ticket().stage).toBe("checks");
  expect(openSessions()).toEqual(["holdout", "review"]);
});

test("a group of checks runs them on entry and goes on without waiting", () => {
  const { step, ticket, started } = setup(FAN.replace("parallel: [holdout, review]", "parallel: [tests, lint]")
    .replace("  holdout:   { step: holdout }\n  review:    { step: review }\n", "  tests:     { check: tests }\n  lint:      { check: lint }\n"));
  expect(step()).toMatchObject({ stage: "pr" });
  expect(started.map((s) => s.stage)).toEqual(["implement", "pr"]);
  expect(ticket().stage).toBe("pr");
});

test("validation: a group names its branches, does no work, and owns the way on", () => {
  const errs = (stages: string) => validateFile("blueprints/x.yaml", `name: x\nstart: a\nstages:\n${stages}`);
  expect(errs("  a: { parallel: [b, c], next: [end] }\n  b: { agent: builder }\n  c: { check: tests }\n")).toEqual([]);
  expect(errs("  a: { parallel: [b], next: [end] }\n  b: { agent: builder }\n")).toContain("stages.a.parallel: a group runs two or more branches");
  expect(errs("  a: { parallel: [b, zz], next: [end] }\n  b: { agent: builder }\n")).toContain('stages.a.parallel: no stage "zz"');
  expect(errs("  a: { parallel: [b, c], agent: builder, next: [end] }\n  b: { agent: x }\n  c: { agent: y }\n")).toContain("stages.a: a group runs its branches and does no work itself (remove agent)");
  expect(errs("  a: { parallel: [b, c] }\n  b: { agent: x }\n  c: { agent: y }\n")).toContain("stages.a.next: a group says where the ticket goes once every branch passes");
  expect(errs("  a: { parallel: [b, c], next: [end] }\n  b: { agent: x, next: [c] }\n  c: { agent: y }\n")).toContain("stages.b.next: b is a branch of a; the group's next applies");
  expect(errs("  a: { parallel: [b, c], next: [end] }\n  b: { agent: x, per: slice }\n  c: {}\n")).toEqual(expect.arrayContaining([
    "stages.b.per: a branch runs once; slices run one at a time", "stages.c: a branch runs an agent or a check (agent, check or step)"]));
  expect(errs("  a: { parallel: [b, c], next: [d] }\n  d: { parallel: [b, c], next: [end] }\n  b: { agent: x }\n  c: { agent: y }\n")).toContain("stages.d.parallel: b is a branch of a already");
});

test("two builders in one group get a warning", () => {
  const { repo } = setup(FAN.replace("parallel: [holdout, review]", "parallel: [holdout, review, fix]") + "  fix:       { step: build }\n");
  const w = gateWarnings("blueprints/fan.yaml", join(repo, ".factory/blueprints/fan.yaml"));
  expect(w.some((x) => /stages\.(implement|checks)/.test(x))).toBe(false); // one builder in the group
  writeFileSync(join(repo, ".factory/blueprints/two.yaml"), "name: two\nstart: g\nstages:\n  g: { parallel: [a, b], next: [end] }\n  a: { step: build }\n  b: { agent: builder }\n");
  expect(gateWarnings("blueprints/two.yaml", join(repo, ".factory/blueprints/two.yaml"))).toEqual([
    "stages.g: a and b build in parallel in the same worktree and can overwrite each other's edits; keep one builder per group"]);
});

test("forcing a ticket to a branch starts its whole group", () => {
  const { db, dir, repo, run, ticket, openSessions } = setup();
  expect(override(db, { dir, repo, id: 7, stage: "review", run })).toMatchObject({ stage: "checks" });
  expect(ticket().stage).toBe("checks");
  expect(openSessions()).toEqual(["holdout", "review"]);
});

test("validation: label is text and irreversible is a boolean; a stage without them is as before", () => {
  const errs = (stages: string) => validateFile("blueprints/x.yaml", `name: x\nstart: a\nstages:\n${stages}`);
  expect(errs("  a: { agent: builder, next: [p] }\n  p: { gate: human, label: Publish v1.8.0, irreversible: true, next: [end] }\n")).toEqual([]);
  expect(errs("  a: { agent: builder, label: 3 }\n")).toContain("stages.a.label: expected text, got number");
  expect(errs("  a: { agent: builder, irreversible: yes please }\n").join()).toMatch(/stages\.a\.irreversible/);
  expect(errs('  a: { agent: builder, label: "  " }\n').join()).toMatch(/stages\.a\.label: text for the page/);
  expect(errs("  a: { parallel: [b, c], label: Checks, next: [end] }\n  b: { agent: x }\n  c: { agent: y }\n")).toEqual([]);
});
