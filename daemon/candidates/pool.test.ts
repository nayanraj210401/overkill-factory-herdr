import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "../cli.ts"; // loads the daemon in its usual order: validate.ts alone trips an import cycle
import { open } from "../db.ts";
import { scriptsConfig } from "../scripts.ts";
import { validateFile } from "../validate.ts";
import { normalize } from "./normalize.ts";
import { buildPool, listCandidates, refreshPool, setCandidateState } from "./pool.ts";
import { repeat } from "./repeat.ts";
import { window } from "./window.ts";

const db = () => { const d = open(join(mkdtempSync(join(tmpdir(), "pool-")), "factory.db")); d.exec("PRAGMA foreign_keys = OFF"); return d; };
let n = 0;
const base = Date.now() - 3600_000;
// A session's calls, one second apart: [tool, input, output bytes].
function session(d: ReturnType<typeof db>, ticket: number, calls: [string, string, number?][]) {
  calls.forEach(([tool, input, out], i) =>
    d.query("INSERT INTO tool_calls (id, ticket, session, at, tool, input, input_bytes, output_bytes) VALUES (?, ?, ?, ?, ?, ?, 0, ?)")
      .run(`c${n++}`, ticket, ticket, new Date(base + ticket * 100_000 + i * 1000).toISOString(), tool, input, out ?? 100));
}
const cfg = (o: Partial<ReturnType<typeof scriptsConfig>> = {}) => ({ ...scriptsConfig(), ...o });

test("normalize replaces paths, ids, numbers, refs and quoted strings and keeps the rest of the command", () => {
  expect(normalize("Bash", "cd /work/a/api && grep -rn 'foo bar' src/lib | head -20")).toBe("cd <path> && grep -rn <str> <path> | head -<n>");
  expect(normalize("Bash", "git checkout feature-x && git log abc1234 --oneline -5")).toBe("git checkout <ref> && git log <ref> --oneline -<n>");
  expect(normalize("Bash", "gh issue view 42 --comments")).toBe("gh issue view <n> --comments");
  expect(normalize("Read", "/a/b.ts")).toBe("Read: <path>");
});

test("two cd/grep runs with different paths in two tickets are one candidate; cd && grep and cd && sed are two", () => {
  const d = db();
  session(d, 1, [["Bash", "cd /a/one && grep -rn foo src", 500], ["Bash", "git status"], ["Bash", "gh issue view 7", 2048]]);
  session(d, 2, [["Bash", "cd /b/two && grep -rn foo src", 700], ["Bash", "git status"], ["Bash", "gh issue view 9", 1024]]);
  const found = window(d).filter((c) => c.evidence.length === 2);
  const grep = found.filter((c) => c.intent.startsWith("cd <path> && grep"));
  expect(grep).toHaveLength(1);
  expect(grep[0].evidence.map((e) => e.ticket).sort()).toEqual([1, 2]);
  expect(grep[0].evidence[0].params.path).toBe("/a/one");

  const e = db();
  session(e, 1, [["Bash", "cd /a && grep foo x"], ["Bash", "git status"], ["Bash", "git diff"]]);
  session(e, 2, [["Bash", "cd /b && sed s/a/b/ x"], ["Bash", "git status"], ["Bash", "git diff"]]);
  session(e, 3, [["Bash", "cd /c && grep foo x"], ["Bash", "git status"], ["Bash", "git diff"]]);
  session(e, 4, [["Bash", "cd /d && sed s/a/b/ x"], ["Bash", "git status"], ["Bash", "git diff"]]);
  const intents = buildPool(e, cfg()).map((c) => c.intent);
  expect(intents.some((i) => i.includes("cd <path> && grep"))).toBe(true);
  expect(intents.some((i) => i.includes("cd <path> && sed"))).toBe(true);
  expect(new Set(intents.filter((i) => i.includes("&& grep") || i.includes("&& sed"))).size).toBe(2);
});

test("a window with a Read after a Grep is marked dependent, and a single ticket is no candidate", () => {
  const d = db();
  session(d, 1, [["Grep", "foo src"], ["Read", "/a/x.ts"], ["Bash", "git status"]]);
  session(d, 2, [["Grep", "foo src"], ["Read", "/a/y.ts"], ["Bash", "git status"]]);
  session(d, 3, [["Bash", "ls"], ["Bash", "pwd"], ["Bash", "whoami"]]);
  const w = window(d);
  expect(w).toHaveLength(1);
  expect(w[0].estimate).toMatchObject({ dependent: true, confidence: "low", calls: 4 });
});

test("repeat finds one call that tickets made with different params", () => {
  const d = db();
  session(d, 1, [["Bash", "gh issue view 7 --comments", 3000]]);
  session(d, 2, [["Bash", "gh issue view 9 --comments", 1000]]);
  session(d, 3, [["Bash", "git status"]]);
  session(d, 4, [["Bash", "git status"]]); // the same call, no params: not a repeat
  const r = repeat(d);
  expect(r).toHaveLength(1);
  expect(r[0]).toMatchObject({ intent: "gh issue view <n> --comments", found_by: ["repeat"], params: [{ name: "n", example: "7" }] });
  expect(r[0].evidence.map((e) => e.params.n)).toEqual(["7", "9"]);
  expect(r[0].estimate.output_kb).toBe(3.9);
});

test("buildPool merges a repeat into the window that covers it and lists both strategies", () => {
  const d = db();
  for (const t of [1, 2]) session(d, t, [["Bash", `gh issue view ${t} --comments`], ["Bash", `gh pr list --search ${t}`], ["Bash", "git log -5"]]);
  const pool = buildPool(d, cfg());
  const w = pool.find((c) => c.intent.includes(" > "))!;
  expect(w.found_by.sort()).toEqual(["repeat", "window"]);
  expect(pool.filter((c) => c.span === "calls" && c.evidence.some((e) => e.params.n === "1"))).toHaveLength(1);
});

test("candidate_strategies, candidate_days and candidate_limit shape the pool", () => {
  const d = db();
  for (const t of [1, 2]) session(d, t, [["Bash", `gh issue view ${t}`], ["Bash", `gh pr list --search ${t}`], ["Bash", "git log -5"]]);
  expect(buildPool(d, cfg({ candidate_strategies: ["repeat"] })).every((c) => c.found_by.join() === "repeat")).toBe(true);
  expect(buildPool(d, cfg({ candidate_strategies: [] }))).toEqual([]);
  expect(buildPool(d, cfg({ candidate_limit: 1 }))).toHaveLength(1);
  expect(buildPool(d, cfg(), Date.now() + 40 * 86_400_000)).toEqual([]);
});

test("the table round-trips, keeps state across a refresh, and drops a new candidate the pool no longer holds", () => {
  const d = db();
  for (const t of [1, 2]) session(d, t, [["Bash", `gh issue view ${t}`], ["Bash", `gh pr list --search ${t}`], ["Bash", "git log -5"]]);
  const first = refreshPool(d, cfg());
  const want = buildPool(d, cfg());
  expect(first).toHaveLength(want.length);
  expect(first[0]).toMatchObject({ intent: want[0].intent, params: want[0].params, evidence: want[0].evidence, estimate: want[0].estimate, found_by: want[0].found_by, state: "new", request: null });
  setCandidateState(d, first[0].id, "asked");
  expect(refreshPool(d, cfg()).map((c) => [c.id, c.state])).toEqual(first.map((c, i) => [c.id, i === 0 ? "asked" : "new"]));
  expect(listCandidates(d)).toHaveLength(first.length);
  expect(() => setCandidateState(d, 999, "asked")).toThrow("no candidate");
  expect(() => setCandidateState(d, first[0].id, "bogus" as any)).toThrow("expected");
  d.exec("DELETE FROM tool_calls");
  expect(refreshPool(d, cfg()).map((c) => c.state)).toEqual(["asked"]);
});

test("scriptsConfig reads the candidate settings and validate checks them", () => {
  expect(scriptsConfig()).toMatchObject({ candidate_strategies: ["window", "repeat", "heavy", "stage"], heavy_kb: 20, candidate_days: 30, candidate_limit: 12 });
  expect(scriptsConfig({ scripts: { candidate_strategies: ["repeat", "nope"], candidate_days: 7, candidate_limit: 3 } })).toMatchObject({ candidate_strategies: ["repeat"], candidate_days: 7, candidate_limit: 3 });
  expect(scriptsConfig({ scripts: { candidate_days: 0, candidate_limit: 1.5 } })).toMatchObject({ candidate_days: 30, candidate_limit: 12 });
  const text = "scripts:\n  candidate_strategies: [window, wat]\n  candidate_days: 0\n  candidate_limit: 5\n";
  const errors = validateFile("factory.yaml", text).join("\n");
  expect(errors).toContain("scripts.candidate_strategies: unknown wat");
  expect(errors).toContain("scripts.candidate_days");
  expect(errors).not.toContain("scripts.candidate_limit");
});
