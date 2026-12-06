import { test, expect } from "bun:test";
import "./artifacts.ts"; // first: it and validate.ts import each other, and only this order loads
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, setMeta } from "./db.ts";
import { buildStatus } from "./status.ts";
import { decidedBy, placeOf, stateOf } from "./babysit.ts";
import { validateStatus } from "../lib/status.js";
import { bsState, roundRows } from "../lib/babysit.js";

const mk = () => {
  const db = open(join(mkdtempSync(join(tmpdir(), "babysit-")), "factory.db"));
  db.query("INSERT INTO tickets (id, title, state, updated_at, tokens_in, tokens_out) VALUES (1, 'Slugify', 'ready', '2026-11-21T00:00:00Z', 5000, 400), (2, 'Quiet', 'ready', '2026-11-21T00:00:00Z', 0, 0)").run();
  return db;
};
const comment = (db: any, n: number, o: Record<string, any> = {}) =>
  db.query("INSERT INTO comments (ticket, n, pr, gh_id, thread, author, place, body, at, round, verdict, reason, judged_at, suggested, fix_commit, replied_at, label) VALUES (1, ?, 7, ?, ?, 'dana', ?, 'say more', '2026-11-21T01:00:00Z', 1, ?, ?, ?, ?, ?, ?, ?)")
    .run(n, `i${n}`, `i${n}`, o.place ?? "src/a.ts:9", o.verdict ?? null, o.reason ?? null, o.judged_at ?? null, o.suggested ?? null, o.fix_commit ?? null, o.replied_at ?? null, o.label ?? null);

test("a ticket with no review comments has no round", () => {
  const s = buildStatus(mk()) as any;
  expect(s.tickets.every((t: any) => !("round" in t))).toBe(true);
});

test("the open round carries each comment's verdict, who decided and where it stands", () => {
  const db = mk();
  db.query("INSERT INTO review_rounds (ticket, round, started_at, tokens_in, tokens_out) VALUES (1, 1, '2026-11-21T01:00:00Z', 2000, 100)").run();
  comment(db, 1, { verdict: "fix", reason: "auto: haiku judged it a clear fix", suggested: "fix", fix_commit: "a1b2c3d" });
  comment(db, 2, { verdict: "fix", suggested: "fix" });
  comment(db, 3, { verdict: "pushback", reason: "out of scope", replied_at: "2026-11-21T02:00:00Z" });
  comment(db, 4, { suggested: "escalate", place: "changes requested" });
  comment(db, 5, { verdict: "escalate", reason: "product call" });
  const s = buildStatus(db) as any;
  expect(validateStatus(s)).toEqual([]);
  const r = s.tickets[0].round;
  expect([r.n, r.closed_at, r.cost]).toEqual([1, null, { input: 3000, output: 300 }]);
  expect(r.comments.map((c: any) => [c.id, c.verdict, c.decided_by ?? null, c.state, c.sha ?? null])).toEqual([
    [1, "fix", "pre-judge", "fixed", "a1b2c3d"],
    [2, "fix", "babysitter", "fixing", null],
    [3, "pushback", "babysitter", "replied", null],
    [4, null, null, "judging", null],
    [5, "escalate", "babysitter", "needs-you", null],
  ]);
  expect(r.comments[0]).toMatchObject({ path: "src/a.ts", line: 9, author: "dana" });
  expect("path" in r.comments[3]).toBe(false); // "changes requested" is no file
  expect(bsState(s.tickets[0])).toBe("ask");
  expect(roundRows(s.tickets[0]).map((x: any) => x.cls)).toEqual(["fix", "fix", "push", "esc", "esc"]);
  expect("round" in s.tickets[1]).toBe(false);
});

test("your label wins as the verdict and the decider; a relabelled escalation no longer needs you", () => {
  const db = mk();
  db.query("INSERT INTO review_rounds (ticket, round, started_at, closed_at) VALUES (1, 1, '2026-11-21T01:00:00Z', '2026-11-21T03:00:00Z')").run();
  comment(db, 1, { verdict: "pushback", reason: "scope", replied_at: "x", label: "fix" });
  comment(db, 2, { verdict: "escalate", reason: "?", label: "pushback" });
  const r = (buildStatus(db) as any).tickets[0].round;
  expect(r.comments.map((c: any) => [c.verdict, c.decided_by, c.state])).toEqual([["fix", "you", "fixing"], ["pushback", "you", "replying"]]);
  expect("cost" in r).toBe(false); // a closed round's end is not recorded
});

test("away_pushbacks counts pushbacks decided inside the away window and not corrected", () => {
  const db = mk();
  db.query("INSERT INTO review_rounds (ticket, round, started_at, closed_at) VALUES (1, 1, '2026-11-21T01:00:00Z', '2026-11-21T03:00:00Z')").run();
  setMeta(db, "away_since", "2026-11-21T00:30:00Z");
  setMeta(db, "away_until", "2026-11-21T04:00:00Z");
  comment(db, 1, { verdict: "pushback", reason: "scope", replied_at: "x", judged_at: "2026-11-21T02:00:00Z" });
  comment(db, 2, { verdict: "pushback", reason: "scope", replied_at: "x", judged_at: "2026-11-21T02:00:00Z", label: "fix" });
  comment(db, 3, { verdict: "pushback", reason: "scope", replied_at: "x", judged_at: "2026-11-21T05:00:00Z" });
  const t = (buildStatus(db) as any).tickets[0];
  expect(t.round.away_pushbacks).toBe(1);
  expect(bsState(t)).toBe("away");
});

test("helpers: decider, place and state", () => {
  expect([decidedBy({}), decidedBy({ verdict: "fix", reason: "auto: x" }), decidedBy({ verdict: "fix" }), decidedBy({ verdict: "fix", label: "fix" })]).toEqual([null, "pre-judge", "babysitter", "you"]);
  expect([placeOf("a/b.ts:3"), placeOf("README.md"), placeOf("changes requested"), placeOf(null)]).toEqual([{ path: "a/b.ts", line: 3 }, { path: "README.md" }, {}, {}]);
  expect(stateOf({}, "pushback")).toBe("replying");
});
