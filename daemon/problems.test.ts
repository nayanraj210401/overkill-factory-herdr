import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, setRepo } from "./db.ts";
import { accessGaps, checkAccess, degraded, factoryHealth, recordProblem } from "./problems.ts";
import { sessionPlugin } from "./skills.ts";
import { absentOf } from "./toolcalls.ts";

const fresh = () => { const db = open(join(mkdtempSync(join(tmpdir(), "p-")), "f.db")); setRepo(db, { slug: "a/b", path: "/x", lead: true }); db.query("INSERT INTO tickets (id, title, blueprint, updated_at) VALUES (1, 't', 'feature', 'x')").run(); return db; };

test("a missing tool or skill degrades the session, is journaled, and is filed once with a count", () => {
  const db = fresh();
  const agent = { tools: ["Read"], skills: ["no-such-skill-xyz"] };
  expect(accessGaps(agent, [], ["Bash", "Write"])).toEqual([{ kind: "tool", item: "Bash" }, { kind: "tool", item: "Write" }, { kind: "skill", item: "no-such-skill-xyz" }]);
  expect(degraded(agent, [], ["Bash", "Write"])).toEqual({ tools: ["Read", "Bash", "Write"], skills: [] });
  expect(accessGaps({ skills: [] }, [], ["Bash"])).toEqual([]); // no tools list: every tool
  for (let i = 0; i < 3; i++) checkAccess(db, { ticket: 1, agent: "researcher", declared: agent, repos: [], need: ["Bash", "Write"], now: `2026-12-02T10:0${i}:00Z` });
  expect(db.query("SELECT text FROM ticket_events WHERE kind = 'access' LIMIT 1").get()).toMatchObject({ text: expect.stringContaining("access degraded: researcher missing tool Bash, tool Write, skill no-such-skill-xyz") });
  const h = factoryHealth(db);
  expect(h.map((x) => [x.item, x.count, x.routed_to, x.needs_person])).toEqual([["Bash", 3, ["maintainer", "learner"], false], ["Write", 3, ["maintainer", "learner"], false], ["no-such-skill-xyz", 3, ["maintainer", "learner"], false]].map((r) => r).sort((a: any, b: any) => 0));
  expect(db.query("SELECT COUNT(*) AS n FROM asks").get()).toEqual({ n: 6 }); // 3 problems x (maintainer, learner), repeats add none
  checkAccess(db, { ticket: 1, agent: "builder", declared: { tools: ["Bash", "Write"] }, repos: [], need: ["Bash", "Write"], now: "2026-12-02T11:00:00Z" });
  expect(db.query("SELECT text FROM ticket_events WHERE kind = 'access' ORDER BY id DESC LIMIT 1").get()).toEqual({ text: "access ok: builder" });
});

test("a session plugin skips a missing skill instead of throwing", () => {
  const at = join(mkdtempSync(join(tmpdir(), "pl-")), "plugin");
  expect(sessionPlugin(at, ["no-such-skill-xyz"], [])).toBeNull();
});

test("only a problem outside the factory needs the person, and it is not routed", () => {
  const db = fresh();
  expect(absentOf("Error: Not logged in · Please run /login")).toEqual({ kind: "login", needsPerson: true });
  expect(absentOf("Error: No such tool available: Write")).toEqual({ kind: "tool", needsPerson: false });
  expect(absentOf("exit code 1")).toBeNull();
  recordProblem(db, { kind: "login", agent: "builder", item: "claude", detail: "x", needsPerson: true, ticket: 1, now: "2026-12-02T10:00:00Z" });
  expect(factoryHealth(db)[0]).toMatchObject({ needs_person: true, routed_to: [] });
});
