// The run panel's Memory and Sessions tabs (ticket redesign 18), as the design draws them: pure
// models the mod's panel-memory.js turns into elements. No Herdr imports, so `node --test` runs it.
import { leadSleep } from "./ticketchat.js";
import { sessionRows, chatSessions } from "./ticketchat.js";

const DEFAULT_WAKE_TOKENS = 4000;
const tok = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n));
export const approxTokens = (text) => Math.ceil(String(text ?? "").length / 4);

// Tokens a lead wake used, from the journal's lead-sleep rows ("lead slept after 2 min, 3000 tokens in, 900 out").
function wakeTokens(ticket) {
  const used = (ticket?.events ?? []).filter((e) => e.kind === "lead-sleep").map((e) => {
    const m = /([\d,]+) tokens in, ([\d,]+) out/.exec(e.text ?? "");
    return m ? Number(m[1].replace(/,/g, "")) + Number(m[2].replace(/,/g, "")) : null;
  }).filter((n) => n != null);
  return used.length ? Math.round(used.reduce((a, b) => a + b, 0) / used.length) : DEFAULT_WAKE_TOKENS;
}
// What the ticket's lead sessions cost in all (their usd, from `factory sessions`).
export const leadCost = (rows) => (rows ?? []).filter((r) => r?.agent === "lead").reduce((a, r) => a + (Number(r.usd) > 0 ? Number(r.usd) : 0), 0);

// The hint card at the top of Memory: asleep (mode sleep), awake, or always on.
export function memoryHint(status, ticket, rows) {
  const sl = leadSleep(status, ticket);
  const cost = `$${leadCost(rows).toFixed(2)} in all`;
  if (sl) {
    const per = tok(wakeTokens(ticket));
    return {
      title: sl.asleep ? "Ticket lead is asleep." : "Ticket lead is awake.",
      body: sl.asleep
        ? "No session is running, so nothing is billed. It wakes when an agent finishes, asks a question or fails, or when you write. It reads the digest, acts, then sleeps again."
        : "Its session is open and billing. It goes back to sleep once nothing is waiting for it.",
      stats: `${sl.wakes} wake${sl.wakes === 1 ? "" : "s"} · about ${per} tokens each · ${cost} · idle cost $0.00`,
    };
  }
  if (status?.ticket_lead?.enabled) return { title: "Ticket lead is always on.", body: "Its session stays open for the whole ticket and keeps its own memory. Set ticket_lead.mode to sleep to have it wake only on events.", stats: cost };
  return { title: "No ticket lead.", body: "Agents advance the ticket themselves. A digest still carries it from one session to the next.", stats: null };
}

// "Ticket digest" card: version, size, and whether there is one to open.
export function digestCard(digest, view) {
  if (!digest?.text) return { title: "Ticket digest", right: "none yet", body: view?.notes?.[0] ?? "No digest yet. The factory writes one after the ticket's next session ends; Rebuild writes one now.", has: false };
  const v = digest.event != null ? `v${digest.event}` : null;
  return { title: "Ticket digest", right: [v, `${tok(approxTokens(digest.text))} tokens`, view?.age].filter(Boolean).join(" · "),
    body: "What the lead reads each time it wakes. A cheap model rewrites it after every session.", has: true };
}

const bullets = (sec) => (sec?.lines ?? String(sec?.body ?? "").split("\n")).map((l) => l.replace(/^\s*[-*]\s+/, "").trim()).filter(Boolean);
// Your answers: the digest's owner-decision section; lessons: its lessons section when it has one.
export function digestLists(sections) {
  const by = (re) => (sections ?? []).find((s) => re.test(s.heading ?? ""));
  return { answers: bullets(by(/decision|answer|owner/i)), lessons: bullets(by(/lesson|learn|repo memory/i)) };
}

export const POLICY_KEYS = ["ticket_lead.mode", "ticket_lead.keep", "ticket_lead.sleep_minutes"];
export function policyLine(status) {
  const mode = status?.ticket_lead?.mode === "sleep" ? "sleep" : "always";
  return `ticket_lead.mode (${mode}) when it sleeps · ticket_lead.keep: recent events a wake loads · ticket_lead.sleep_minutes: idle time before it sleeps`;
}

// The Sessions tab. Glyph by state: live ●, asleep ☾, asks ?, ended ✓, parked ⏸.
export const GLYPHS = { live: "●", asleep: "☾", asks: "?", ended: "✓", parked: "⏸" };
export function sessionList({ rows, ticket, status, now = Date.now(), kind }) {
  const base = sessionRows(rows, now);
  const raw = Object.fromEntries((rows ?? []).map((r) => [r.id, r]));
  const parked = kind === "parked" || ticket?.state === "parked";
  const out = base.map((x, i) => {
    const r = raw[x.id] ?? {};
    const lead = r.agent === "lead";
    let state = x.live ? "live" : "ended";
    if (x.live && kind === "asks" && ticket?.terminal && r.terminal === ticket.terminal) state = "asks";
    if (!x.live && lead && status?.ticket_lead?.mode === "sleep") state = "asleep";
    if (!x.live && !lead && !x.own && parked && i === base.findIndex((y) => !y.live && !y.own)) state = "parked";
    const word = { live: "live", asleep: "asleep", asks: "asks you", ended: "ended", parked: "parked" }[state];
    const button = x.attach ? "Attach" : state === "asleep" ? "Wake" : !x.live && r.transcript ? "Replay" : null;
    return { id: x.id, own: x.own, state, glyph: GLYPHS[state], name: x.name, badge: x.badge,
      sub: [word, x.time, x.cost].filter(Boolean).join(" · "), button, attach: x.attach, transcript: r.transcript ?? null };
  });
  // A sleeping lead with no session row yet is still on the ticket.
  const sl = leadSleep(status, ticket);
  if (sl?.asleep && !out.some((x) => x.state === "asleep")) out.unshift({ id: "lead", own: false, state: "asleep", glyph: GLYPHS.asleep, name: "Ticket lead", badge: null, sub: `asleep · ${sl.memory.toLowerCase()}`, button: "Wake", attach: null, transcript: null });
  return out;
}

// "+ Session": `factory chat <id>` starts your own claude in the ticket's worktree. It takes no agent
// or branch choice, so the card says what it does instead of offering pickers.
export const NEW_SESSION_HINT = "A new session is your own claude in this ticket's worktree. The factory never restarts or answers it; it reads its commits and cost, and tells the lead at its next wake.";
export const SESSIONS_EMPTY = "No sessions yet. They appear here once the ticket starts: the lead, the builders, and any you open yourself.";
export const yoursCount = (rows, ticket) => chatSessions(rows, ticket).filter((x) => x.own && x.open).length;
