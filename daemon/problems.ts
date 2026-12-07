// Factory problems (#10075): an agent that lacks a tool or skill it should have, or a stage that
// ends with no output. Each distinct problem (kind + agent + item) is one row with a count. The
// first sighting asks the maintainer and the learner; repeats only bump the count and add the
// ticket. Nothing here asks the person or parks a ticket; `needs_person` is set only for a fix
// outside the factory (a login, a harness plugin), and Home shows those first.
import type { Database } from "bun:sqlite";
import { leadRepo } from "./db.ts";
import { ask } from "./ask.ts";
import { journal } from "./journal.ts";
import { resolveSkill, type Access } from "./skills.ts";

export type FactoryProblem = { key: string; kind: string; agent: string; item: string; detail: string; first_seen: string; last_seen: string; count: number; tickets: number[]; routed_to: string[]; needs_person: boolean };

const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

// What a session of this agent is missing: tools the stage needs that its `tools:` list leaves out,
// and listed skills that exist nowhere. [] when it has all it needs.
export function accessGaps(agent: Access | null, repos: (string | null | undefined)[], need: string[]) {
  const tools = Array.isArray(agent?.tools) ? list(agent!.tools) : null; // no list: every tool
  return [
    ...(tools ? need.filter((t) => !tools.includes(t)).map((t) => ({ kind: "tool", item: t })) : []),
    ...list(agent?.skills).filter((s) => !resolveSkill(repos, s)).map((s) => ({ kind: "skill", item: s })),
  ];
}

// The agent as the session gets it: the needed tools added, the missing skills dropped.
export function degraded<T extends Access>(agent: T | null, repos: (string | null | undefined)[], need: string[]): T | null {
  if (!agent) return agent;
  const gaps = accessGaps(agent, repos, need);
  if (!gaps.length) return agent;
  const out: any = { ...agent };
  if (Array.isArray(agent.tools)) out.tools = [...list(agent.tools), ...gaps.filter((g) => g.kind === "tool").map((g) => g.item)];
  if (Array.isArray(agent.skills)) out.skills = list(agent.skills).filter((s) => !gaps.some((g) => g.kind === "skill" && g.item === s));
  return out;
}

const noRun = () => ({ code: 1, out: "" });

export function recordProblem(db: Database, o: { kind: string; agent: string; item: string; detail: string; ticket?: number | null; needsPerson?: boolean; now: string }) {
  const key = `${o.kind}:${o.agent}:${o.item}`;
  const row = db.query("SELECT * FROM factory_problems WHERE key = ?").get(key) as any;
  if (row) {
    const tickets: number[] = JSON.parse(row.tickets);
    if (o.ticket != null && !tickets.includes(o.ticket)) tickets.push(o.ticket);
    db.query("UPDATE factory_problems SET count = count + 1, last_seen = ?, tickets = ?, needs_person = ? WHERE key = ?")
      .run(o.now, JSON.stringify(tickets), row.needs_person || o.needsPerson ? 1 : 0, key);
    return false;
  }
  const slug = leadRepo(db)?.slug ?? "";
  const routed: string[] = [];
  const text = `Factory bug: ${o.kind} "${o.item}" is missing for the ${o.agent} agent. ${o.detail}`;
  if (!o.needsPerson) for (const to of ["maintainer", "learner"]) {
    try { ask(db, { to, text, why: `seen on ${o.ticket != null ? `#${o.ticket}` : "a session"}; the factory health list on Home counts repeats`, from: "daemon", about: o.ticket ?? null, slug, run: noRun, now: o.now }); routed.push(to); } catch {}
  }
  db.query("INSERT INTO factory_problems (key, kind, agent, item, detail, first_seen, last_seen, count, tickets, routed_to, needs_person) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)")
    .run(key, o.kind, o.agent, o.item, o.detail, o.now, o.now, JSON.stringify(o.ticket != null ? [o.ticket] : []), JSON.stringify(routed), o.needsPerson ? 1 : 0);
  return true;
}

// A session starting: one journal line, `access ok` or `access degraded: missing …`, and each gap recorded.
// Never throws: a check that fails must not stop the session.
export function checkAccess(db: Database, o: { ticket: number; agent: string; declared: Access | null; repos: (string | null | undefined)[]; need: string[]; now: string }) {
  try {
    const gaps = accessGaps(o.declared, o.repos, o.need);
    journal(db, { ticket: o.ticket, kind: "access", text: gaps.length ? `access degraded: ${o.agent} missing ${gaps.map((g) => `${g.kind} ${g.item}`).join(", ")}; the session starts without ${gaps.some((g) => g.kind === "skill") ? "the skills" : "its own tool list"}, with the needed tools granted` : `access ok: ${o.agent}`, at: o.now });
    for (const g of gaps) recordProblem(db, { kind: g.kind, agent: o.agent, item: g.item, detail: g.kind === "tool" ? `Its tools: list leaves it out, so a stage that needs it can't finish.` : `No SKILL.md found for it in .factory/skills/ or ~/.factory/skills/.`, ticket: o.ticket, now: o.now });
    return gaps;
  } catch { return []; }
}

// The Factory health list for status.json: each distinct problem once, needs-you ones first.
export function factoryHealth(db: Database) {
  return (db.query("SELECT * FROM factory_problems ORDER BY needs_person DESC, last_seen DESC LIMIT 20").all() as any[]).map((r) => ({
    kind: r.kind, agent: r.agent, item: r.item, detail: r.detail, count: r.count, first_seen: r.first_seen, last_seen: r.last_seen,
    tickets: JSON.parse(r.tickets) as number[], routed_to: JSON.parse(r.routed_to) as string[], needs_person: !!r.needs_person }));
}
