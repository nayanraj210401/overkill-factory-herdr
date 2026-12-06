// What the run panel's Brief, Activity and Changes tabs say (docs/prototypes/ticket-v2: .doc, .answered, .ev, .files,
// .rules). Pure: mods/factory-ticket/panel-ticket.js draws it.
import { section, askShort, askSource, cut, when } from "./ticketv2.js";
import { triagePick } from "./ticketchat.js";

const strip = (s) => (s ?? "").replace(/<!--[\s\S]*?-->/g, "").replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim();
const plain = (s) => strip(s).replace(/^\*|\*$/g, "").trim();

// A list in Markdown as rows: "- [x] text" is done, "- [ ] text" or "- text" is not.
export function bullets(text) {
  return (text ?? "").replace(/<!--[\s\S]*?-->/g, "").split("\n").map((l) => l.trim()).filter((l) => /^([-*]|\d+[.)])\s+/.test(l))
    .map((l) => { const b = l.replace(/^([-*]|\d+[.)])\s+/, ""); return { text: strip(b.replace(/^\[[ xX]\]\s*/, "")), marked: /^\[[xX]\]/.test(b) || /✓/.test(b) }; })
    .filter((x) => x.text && !/^none\.?$/i.test(x.text));
}

// GATES.md: "**Grooming · answered by you:** Question? → *Answer*" under Questions, bullets under Decisions.
export function gateAnswers(md) {
  const q = (section(md, /^questions?\b/i) ?? "").split("\n").map((l) => l.trim().replace(/^[-*]\s+/, "")).filter(Boolean);
  const asked = q.map((l) => {
    const m = l.match(/^\*\*(.+?):?\*\*:?\s*(.+?)\s*(?:→|->)\s*(.+)$/);
    if (m) return { who: strip(m[1]), ask: strip(m[2]), answer: plain(m[3]) };
    const n = l.match(/^\*\*(.+?):?\*\*:?\s*(.+)$/);
    return n ? { who: strip(n[1]), ask: strip(n[2]), answer: null } : { who: "", ask: strip(l), answer: null };
  }).filter((x) => x.ask);
  const decided = bullets(section(md, /^decisions?\b|^decided\b|^decisions made/i)).map((x) => x.text);
  return { answered: asked.filter((x) => x.answer), unanswered: asked.filter((x) => !x.answer), decided };
}

const FILE_CHIPS = [["GROOMING.md", "what triage made of it"], ["INTENT.md", "the spec"], ["ORIGIN.md", "where it was spawned from"], ["GATES.md", "answered and decided"]];

// The Brief tab: the ask as a doc card, its questions with their answers, where it came from, the blueprint pick.
export function briefModel(ticket, files, repo, waiting = [], rulesReady = false) {
  const intent = files?.["INTENT.md"] ?? null;
  const goal = section(intent, /^goal\b/i);
  const done = bullets(section(intent, /^(done when|acceptance|success|definition of done)\b/i));
  const finished = ["ready", "merged"].includes(ticket.state) || rulesReady;
  const out = section(intent, /^out of scope\b|^non-goals?\b/i);
  const short = askShort(files);
  const file = intent != null ? "INTENT.md" : files?.["GROOMING.md"] != null ? "GROOMING.md" : null;
  const g = gateAnswers(files?.["GATES.md"]);
  const src = askSource(ticket, repo, files);
  const pick = triagePick(ticket, files);
  const open = (waiting ?? []).map((q) => ({ label: q.label, ask: q.text, who: q.who }));
  return {
    doc: { file, goal: goal ? strip(goal) : short, doneWhen: done.map((x) => ({ text: x.text, ok: finished || x.marked })), outOfScope: out ? strip(out) : null,
      by: file === "INTENT.md" ? "written by the spec stage" : file ? "written by triage" : null },
    open, answered: g.answered, decided: g.decided,
    source: { line: src.line, url: src.url },
    refs: FILE_CHIPS.filter(([f]) => files?.[f] != null).map(([f, tip]) => ({ file: f, tip })),
    pick: pick ? { blueprint: pick.blueprint, reason: pick.reason } : ticket.blueprint ? { blueprint: ticket.blueprint, reason: null } : null,
    empty: !file && !open.length && !g.answered.length,
  };
}

// Who an event is from, for the Activity tab's tag: the row's own `who`, else the kind's usual one.
const KIND_WHO = { groomed: "triage", blueprint: "triage", ask: "you", answer: "you", talk: "you", "send-back": "you", restart: "you", pause: "you", resume: "you",
  "recover-restart": "daemon", "recover-retry": "daemon", recovery: "daemon", "recovery-parked": "daemon", retry: "daemon", "output-retry": "daemon",
  "output-degraded": "daemon", conflict: "daemon", handoff: "daemon", "plan-wait": "daemon", parked: "daemon", pr: "daemon", merged: "daemon", digest: "lead", "digest-edit": "you", "digest-failed": "daemon" };
export function actorOf(e) {
  if (e.who) return e.who;
  if (String(e.kind).startsWith("lead-")) return "lead";
  if (e.kind === "learned" || e.kind === "learner") return "learner";
  return KIND_WHO[e.kind] ?? "agent";
}
// The event log, newest first: { time, who, text }.
export function eventLog(events, now = Date.now(), limit = 40) {
  return [...(events ?? [])].reverse().slice(0, limit).map((e) => ({ time: when(e.at, now), who: actorOf(e), text: cut(strip(e.text), 200) }));
}
export const WHO_TONE = { daemon: "working", triage: "accent", learner: "done", you: "ask", lead: "muted", agent: "muted" };
export const whoTone = (who) => WHO_TONE[who] ?? "muted";

// The Changes tab's rules grid: pairs, so each row has two columns.
export function ruleRows(rules) {
  const mark = (r) => (r.result === "pass" ? "ok" : r.result === "fail" || r.result === "broken" ? "bad" : "dim");
  const items = (rules ?? []).map((r) => ({ text: r.rule, tone: mark(r), mark: mark(r) === "ok" ? "✓" : mark(r) === "bad" ? "✕" : "○", detail: r.detail }));
  const rows = [];
  for (let i = 0; i < items.length; i += 2) rows.push(items.slice(i, i + 2));
  return { rows, pass: items.filter((x) => x.tone === "ok").length, total: items.length };
}
// "+3" / "−1", empty when zero.
export const plus = (n) => (n ? `+${n}` : "");
export const minus = (n) => (n ? `−${n}` : "");
