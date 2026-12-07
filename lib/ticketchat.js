// The V2 Ticket page's Chat view (mods/factory-chat, adapted from herdr-chat): which of the
// ticket's agent sessions it shows, the transcript it reads, and the terminal it types into.
// Pure, no Herdr imports, so the chat, the page and `node --test` share it.
import { v2UI } from "./model.js";
import { endStep, hasPrStep } from "./blueprints.js";
import { talkable } from "./actions.js";
import { when, cut, digestView, activity, ticketKind, buttons, section } from "./ticketv2.js";

// The one line above the chat: whose turn it is. Derived from ticketKind and the ticket's own
// data, no daemon state. `agents`: how many sessions are live (default one while it works).
// tone: ask (waits on you), work (an agent runs), idle (nothing runs, nothing to do).
export function turnBanner(ticket, agents = 1) {
  if (!ticket) return { text: "Nothing is running", tone: "idle" };
  const kind = ticketKind(ticket);
  const n = Math.max(1, agents | 0);
  if (kind === "asks") return { text: `${ticket.agent ?? ticket.stage ?? "Its agent"} is waiting for you`, tone: "ask" };
  if (kind === "parked") return { text: ticket.needs?.kind === "question" || (ticket.questions?.length ?? 0) > 0 ? "Parked on a question · waiting on you" : "Parked on a hard stop · waiting on you", tone: "ask" };
  if (kind === "working") return { text: n === 1 ? "1 agent working" : `${n} agents working`, tone: "work" };
  if (kind === "ready") return { text: "Nothing is running · your merge", tone: "ask" };
  const other = { grooming: "Triage is reading the ticket", queued: "Queued · nothing is running yet", paused: "Paused · waiting on you",
    blocked: "Blocked · nothing is running", merged: "Merged · nothing left to do", closed: "Closed · nothing left to do" }[ticket.state];
  return { text: other ?? "Nothing is running", tone: ticket.state === "paused" ? "ask" : "idle" };
}

// The "Your move" card at the end of the chat (ticket redesign, phase 2): null when nothing
// needs the person, else why it is theirs and what they can do. From ticketKind and buttons, no
// daemon state. `question`: the agent's live question ({ question, options }) when it asks;
// `waiting`: a parked ticket's open questions ({ label, text }).
// input: the answer box ("Send" types into the live terminal; "Answer & resume" restarts the stage).
// `blueprint`: the ticket's blueprint (blueprints.json), whose end step names the last card.
export function yourMove(ticket, { question = null, waiting = [], blueprint = null } = {}) {
  const kind = ticket ? ticketKind(ticket) : "other";
  if (kind === "asks") {
    const who = ticket.agent ?? ticket.stage ?? "its agent";
    return { kind, title: `${who} asks you`, reason: question?.question || ticket.needs?.text || "Its agent asks you in its terminal.",
      options: question?.options ?? [], input: { placeholder: "Or type your own answer…", submit: "Send", hint: "Typed into the live terminal, the same as answering there; it opens after." },
      buttons: buttons(ticket, kind) };
  }
  if (kind === "parked") {
    const qs = waiting.map((q) => `${waiting.length > 1 ? `${q.label} · ` : ""}${q.text}`);
    const question_ = qs.length > 0 || ticket.needs?.kind === "question";
    return { kind, title: question_ ? "Parked on a question" : "Parked on a hard stop",
      reason: qs.length ? qs.join("\n") : ticket.needs?.text ?? "It stopped.", options: [],
      input: { placeholder: "Or type your own answer…", submit: "Answer & resume",
        hint: `Restarts ${ticket.state === "grooming" ? "grooming" : ticket.stage ?? "its stage"} with your answer${talkable(ticket) ? "; u talks it through in a fresh session instead" : ""}.` },
      buttons: buttons(ticket, kind) };
  }
  if (kind === "ready") {
    // The blueprint's end step names the card; a blueprint with no PR step never says PR.
    const end = blueprint ? endStep(blueprint) : null;
    const pr = Boolean(ticket.pr) && (!blueprint || hasPrStep(blueprint));
    const label = end?.label ?? null;
    const base = buttons(ticket, kind);
    const primary = base.find((b) => b.id === "merge" || b.id === "accept");
    const btns = !pr && primary?.id === "merge" ? base.map((b) => (b === primary ? { id: "accept", label: "Accept", key: "m", tone: "primary", action: { kind: "merge" } } : b)) : base;
    const named = btns.map((b) => (label && (b.id === "merge" || b.id === "accept") ? { ...b, label } : b));
    return { kind, title: pr && !label ? "The PR is ready for you" : end ? `${end.id} is ready for you` : "Ready for you to accept",
      reason: pr ? "Its checks passed. Read the diff, then merge, or send it back."
        : `Its work is done. Read the diff, then ${label ? `choose ${label}` : "accept"}, or send it back.`,
      options: [], input: null, buttons: named };
  }
  return null;
}

// ── phase 8: blank start and triage ─────────────────────────────────────────────────────────
// A ticket nobody has pushed: queued, never groomed, no session or stage. (A `factory new` ticket
// is groomed on the next tick; one held by the start hold, or added with --start, waits here.)
const GROOMED = (e) => e.kind === "groomed";
export const blankStart = (t) => Boolean(t) && t.state === "queued" && !t.terminal && !t.stage && !(t.events ?? []).some(GROOMED);

// The start paths of a blank ticket, each a different existing `factory` command.
// Talk it through: `factory groom` starts the triager (the repo's grooming agent, agents/triager.md), which
// reads the issue and the code and asks what it can't settle in its own terminal; its session shows in the
// chat and the Sessions tab (Attach). Already groomed: `factory start` skips triage. There is no third
// mechanism: "hand it to the factory" would be the same `factory groom` (a ticket lead answers its
// questions only where the repo runs the lead, a repo setting, not a per-ticket choice), so it is not offered.
export function startPaths(t) {
  if (!blankStart(t)) return null;
  const id = String(t.id);
  return [
    { id: "talk", label: "Talk it through", args: ["groom", id], done: `#${t.id}: triage started; answer its questions in its terminal (Sessions tab, Attach)`,
      tip: "The triage agent reads the ticket and the code, asks you what it can't settle in its terminal, then picks a blueprint. It starts once nothing is left to ask." },
    { id: "groomed", label: "Already groomed", args: ["start", id], done: `#${t.id} started`,
      tip: `Starts it now on the ${t.blueprint ?? "default"} blueprint, without triage.` },
  ];
}

// ── phase 9: brief and push ─────────────────────────────────────────────────────────────────
// Triage is done (its `groomed` event) and the ticket has not started: queued, no stage, no session.
// Under `grooming.start: manual` (factory.yaml) the daemon leaves it here until `factory start`; under the
// default `auto` it starts on its own, so this state is brief. `factory start` is the same command either way.
export const briefReady = (t) => Boolean(t) && t.state === "queued" && !t.terminal && !t.stage && (t.events ?? []).some(GROOMED);

const bullets = (text) => (text ?? "").replace(/<!--[\s\S]*?-->/g, "").split("\n").map((l) => l.trim().replace(/^([-*]|\d+[.)])\s+/, "").replace(/\*\*|__|`/g, "").trim())
  .filter((l) => l && !/^none\.?$/i.test(l) && !l.startsWith("|"));

// GROOMING.md is free-form: a few lines on what was found, then `## Decisions` (the questions and answers).
// What the brief shows: `what` (a "What"/"Summary"/"Goal" section, else the first paragraph before any
// Decisions), `questions` (an "Open questions" section, else the questions Decisions lists that have no
// answer yet; at most 5), and `decided` (how many Decisions are answered). Missing parts are null/[].
export function briefParts(md) {
  const text = (md ?? "").replace(/<!--[\s\S]*?-->/g, "");
  const head = text.split(/^(?=#{1,4}\s*decisions\b)/im)[0];
  const para = (x) => x.split(/\n\s*\n/).map((p) => p.trim()).find((p) => p && !/^[#|]/.test(p));
  const named = section(text, /^(what|summary|goal|scope)\b/i);
  const what = (named ?? para(head) ?? "").replace(/\*\*|__|`/g, "").replace(/^\s*[-*]\s+/gm, "").replace(/\s+/g, " ").trim();
  const open = section(text, /^open questions?\b/i);
  const decisions = bullets(section(text, /^decisions\b/i));
  const unanswered = decisions.filter((l) => /\?\s*$/.test(l) || /\b(unanswered|open|tbd|pending)\b/i.test(l));
  return { what: what ? cut(what, 280) : null, questions: (open ? bullets(open) : unanswered).slice(0, 5).map((q) => cut(q, 160)),
    decided: decisions.length - unanswered.length };
}

// The Brief card, shown once the ticket is groomed and not started: what triage found, the blueprint it
// picked and why (triagePick), its open questions, and Push to factory (`factory start`, the same command
// as Already groomed). GROOMING.md opens in the file popup. null before triage is done.
export function briefCard(t, files) {
  if (!briefReady(t)) return null;
  const md = files?.["GROOMING.md"] ?? null;
  const parts = briefParts(md);
  const pick = triagePick(t, files);
  const id = String(t.id);
  return { id: t.id, what: parts.what, blueprint: pick?.blueprint ?? t.blueprint ?? null, reason: pick?.reason ?? null, questions: parts.questions, decided: parts.decided,
    file: md == null ? null : "GROOMING.md",
    empty: md == null ? "GROOMING.md isn't there; the brief is what triage picked." : null,
    push: { id: "push", label: "Push to factory", args: ["start", id], done: `#${t.id} started`,
      tip: `Starts it now on the ${pick?.blueprint ?? t.blueprint ?? "default"} blueprint. Nothing runs until you push.` } };
}

// Has a blueprint been picked? Triage's `groomed` event or your `pick` says so; a ticket past the queue has one.
export const blueprintPicked = (t) => Boolean(t) && (!["queued", "grooming"].includes(t.state) || Boolean(t.stage) || (t.events ?? []).some((e) => GROOMED(e) || e.kind === "blueprint"));
export const NO_PIPELINE = "steps appear once triage picks a blueprint";
export const NO_BLUEPRINT = "No blueprint yet. Triage picks one once the ticket is pushed, and its steps show here.";
// The stage strip while there is no blueprint: one Interview step, not a pipeline.
export const interviewStrip = () => [{ name: "Interview", state: "now", sub: NO_PIPELINE, pulse: false, asks: false }];

// Triage's pick from its `groomed` event ("groomed: runs the quick blueprint") and GROOMING.md's reason
// (a "Why"/"Reason"/"Blueprint" section, else its first paragraph). null before triage has picked.
export function triagePick(t, files) {
  const e = [...(t?.events ?? [])].reverse().find(GROOMED);
  const m = e?.text.match(/runs the (\S+) blueprint/);
  if (!m) return null;
  const md = files?.["GROOMING.md"] ?? "";
  const hit = md.split(/^(?=#{1,4}\s)/m).find((p) => /^#+\s*(why|reason|rationale|blueprint)\b/i.test(p));
  const raw = (hit ? hit.split("\n").slice(1).join("\n") : md.replace(/<!--[\s\S]*?-->/g, "").split(/\n\s*\n/).map((x) => x.trim()).find((x) => x && !/^[#|]/.test(x)) ?? "")
    .replace(/\*\*|__|`/g, "").replace(/^\s*[-*]\s+/gm, "").replace(/\s+/g, " ").trim();
  const reason = raw ? cut(raw, 160) : null;
  return { blueprint: m[1], reason, line: `triage picked ${m[1]}${reason ? `: ${reason}` : ""}`,
    // `factory pick` works until the ticket starts.
    overridable: ["queued", "grooming"].includes(t.state) && !t.stage };
}
// Chips for `factory pick <id> <blueprint>`: the other blueprints (blueprints.json), minus the ones triage never picks.
export const pickChips = (t, pick, names) => (pick?.overridable ? (names ?? []).filter((n) => n !== pick.blueprint && n !== "maintenance" && n !== "factory").map((n) => ({ id: n, label: n, args: ["pick", String(t.id), n], done: `#${t.id} runs the ${n} blueprint` })) : []);

// The run panel's tabs, beside the chat: everything the old Overview held. ⌘⌥1–6 pick them in this order.
// Blueprint: the stages and the plan's slices; Activity: the journal and the checks; Brief: the
// ask and its questions; Memory: the digest; Changes: the files. `counts` are optional badges.
export const RUN_TABS = [
  { id: "blueprint", title: "Blueprint" },
  { id: "activity", title: "Activity" },
  { id: "brief", title: "Brief" },
  { id: "memory", title: "Memory" },
  { id: "changes", title: "Changes" },
  { id: "sessions", title: "Sessions" },
];
export const runTab = (id) => RUN_TABS.find((x) => x.id === id) ?? RUN_TABS[0];

// Ticket lead (factory.yaml ticket_lead, status.json `ticket_lead.enabled`): on top of V2_UI. Off, the page
// shows none of the lead's parts: the chat is the agent's session and the panel has no lead line.
export const leadOn = (s) => v2UI(s) && s?.ticket_lead?.enabled === true;
// The ticket page's lead indicator: null when the factory reports no ticket_lead; else on/off and what to do about it.
export const leadStatus = (s) => {
  const c = s?.ticket_lead;
  if (!c) return null;
  const on = c.enabled === true;
  return { on, text: on ? (v2UI(s) ? "ON" : "ON · open this page with ui.v2 to see it") : "OFF · agents advance the ticket themselves" };
};
// Lead sleeps (ticket_lead.mode: sleep, status.json ticket_lead.mode): the lead has no standing
// session. Asleep = its newest wake/sleep journal row is a sleep (or there is none yet). Null in
// the default always mode, so the page there is unchanged. `wakes`: the lead-wake rows the page has.
export const LEAD_ASLEEP = "Ticket lead asleep · wakes when you send";
export function leadSleep(s, ticket) {
  if (!leadOn(s) || s?.ticket_lead?.mode !== "sleep") return null;
  const marks = (ticket?.events ?? []).filter((e) => e.kind === "lead-wake" || e.kind === "lead-sleep");
  const asleep = marks.length === 0 || marks.at(-1).kind === "lead-sleep";
  const wakes = marks.filter((e) => e.kind === "lead-wake").length;
  return { asleep, wakes, text: asleep ? LEAD_ASLEEP : "Ticket lead awake", memory: `Lead woke ${wakes} time${wakes === 1 ? "" : "s"}` };
}
// The lead's own chat: what you type goes to the lead as a note (`factory ask <repo>:lead`), which the
// daemon journals as a lead-person-message. No agent session is typed into.
export const leadSend = (ticket, s, text) => {
  const t = (text ?? "").trim();
  const repo = ticket?.repos?.find((r) => r.lead)?.slug ?? s?.factory?.repo;
  return t && repo ? ["ask", `${repo}:lead`, t, "--ticket", String(ticket.id), "--from", "you"] : null;
};
// The journal's lead-* events, oldest first (the chat's transcript).
export const leadEvents = (ticket) => (ticket?.events ?? []).filter((e) => e.kind?.startsWith("lead-") || (e.kind === "ask" && e.text?.startsWith("you asked")));
// The run panel's lead line: its state and the PRs.
export const leadLine = (ticket) => {
  const evs = leadEvents(ticket), last = evs.filter((e) => e.kind?.startsWith("lead-")).at(-1);
  const prs = ticket?.prs ?? [];
  return { last: last ? last.text : "no lead events yet", prs: prs.map((p) => `${p.repo.split("/").pop()} #${p.number} ${p.state}`) };
};
// What the factory does on its own, from the journal's events: each one a quiet line, never a question.
// An event is an action when its kind is one of these; `who` is the row's actor (ticket_events.who), or the
// kind's usual one on rows from before the column. The text is the daemon's own words, trimmed of the
// tail that says nothing to the person.
export const ACTOR_TAGS = { you: "you", triage: "triage", daemon: "daemon", agent: "agent", learner: "learner", lead: "lead" };
const ACTION_KINDS = {
  "recover-restart": "daemon", "recover-retry": "daemon", recovery: "daemon", "recovery-parked": "daemon", retry: "daemon",
  "output-retry": "daemon", "output-degraded": "daemon", conflict: "daemon", handoff: "daemon", "plan-wait": "daemon", restart: "you",
};
const NOTHING = new Set(["recover-restart", "recover-retry", "recovery", "retry", "output-retry", "conflict", "handoff", "plan-wait"]);
export function daemonActions(events, now = Date.now(), limit = 3) {
  const rows = (events ?? []).filter((e) => e.kind in ACTION_KINDS).map((e) => {
    const who = ACTOR_TAGS[e.who] ? e.who : ACTION_KINDS[e.kind];
    const text = String(e.text ?? "").replace(/\s+/g, " ").trim();
    const parked = e.kind === "recovery-parked" || /^parked/.test(text);
    return { kind: e.kind, who, text, at: e.at, time: when(e.at, now), mark: parked ? "⏸" : "↻", tone: parked ? "warn" : "dim",
      line: who === "you" ? text : `${who} ${text}${NOTHING.has(e.kind) && !parked ? " · nothing for you to do" : parked ? " · it needs you" : ""}` };
  });
  return rows.slice(-limit).reverse();
}
// A factory-ticket command ("tab-3", from keys.json) as the run panel tab it picks, or null: ⌘⌥1–6 are RUN_TABS' order.
export const tabOf = (command) => RUN_TABS[Number(/tab-(\d)$/.exec(command)?.[1]) - 1]?.id ?? null;

export const NO_AGENT = "No agent running. Press + to open your own session, or use Talk it through (u) or Answer & resume.";

// A session with this stage is the person's own on the ticket, outside its blueprint (daemon/chat.ts).
export const OWN_STAGE = "chat";

// `factory sessions <id> --json`'s rows as the switcher's: oldest first, each numbered within
// its stage ("implement · 2 · 10:04"). `live`: the session whose terminal the ticket's agent
// runs in now (status.json's terminal is the open session's). `file`: its Claude transcript.
export function chatSessions(rows, ticket, now = Date.now()) {
  const seen = {};
  return (rows ?? []).filter((r) => r && typeof r.stage === "string").map((r) => {
    const n = (seen[r.stage] = (seen[r.stage] ?? 0) + 1);
    const live = !r.ended_at && Boolean(ticket?.terminal) && r.terminal === ticket.terminal;
    const own = r.stage === OWN_STAGE;
    return {
      id: r.id, stage: r.stage, n, agent: own ? "your session" : r.agent ?? null, terminal: r.terminal ?? null, live,
      open: !r.ended_at, own, paused: Boolean(r.paused_ticket),
      file: r.transcript ?? null, claude: r.claude_session ?? null, cloud: r.agent === "cloud",
      label: `${own ? "your session" : r.stage} · ${n} · ${r.started_at ? when(r.started_at, now) : "?"}`,
    };
  });
}

// The session the chat shows: the one you picked, else the live one, else the newest with a
// transcript, else the newest.
export function pickSession(list, picked = null) {
  return list.find((x) => x.id === picked) ?? list.find((x) => x.live) ?? list.findLast((x) => x.file || x.claude) ?? list.at(-1) ?? null;
}

// What the chat does with the shown session: the transcript it reads, the terminal it types
// into (only the live session's, only on a real factory), and why it's read-only when it is.
export function chatTarget(ticket, session, { daemon = true, sessions = [] } = {}) {
  const file = session?.file ?? null;
  if (!daemon) return { file, terminal: null, readonly: true, note: "Sample data: a real ticket's agent chats here." };
  if (!ticket?.terminal) return { file, terminal: null, readonly: true, note: NO_AGENT };
  if (session && !session.live) {
    const live = sessions.find((x) => x.live);
    return { file, terminal: null, readonly: true, note: `An earlier session, read-only.${live ? ` ${live.label} is live: pick it to message the agent.` : ""}` };
  }
  return { file, terminal: ticket.terminal, readonly: false, note: null };
}

// The Your session button in the chat's head: open your own session on the ticket (pausing a
// running blueprint), or close the open one (resuming a ticket it paused). Null where there's no
// worktree to work in, or on sample data. `factory chat <id> [--close]` does the work.
export function ownChat(ticket, sessions, daemon = true) {
  if (!daemon || !ticket || ["grooming", "queued", "closed", "merged"].includes(ticket.state)) return null;
  const open = (sessions ?? []).find((x) => x.own && x.open);
  if (open) return { action: "close", args: ["chat", String(ticket.id), "--close"], label: "Close your session",
    tip: open.paused ? "End your session; the blueprint resumes where it paused" : "End your session" };
  return { action: "open", args: ["chat", String(ticket.id)], label: "Your session",
    tip: ticket.state === "running" ? "Your own session on this ticket, outside the blueprint. The blueprint pauses until you close it." : "Your own session on this ticket, outside the blueprint" };
}

// The Sessions tab (ticket redesign, phase 6): every session on the ticket from `factory sessions
// <id> --json`, the factory's (lead, planner, builders, pr-writer...) and yours (stage "chat").
// Live ones first, then newest first. `attach`: the terminal to open, only for a live session.
// Yours is badged "yours", and the factory never restarts, answers or advances it (daemon/chat.ts).
export function sessionRows(rows, now = Date.now()) {
  const list = (rows ?? []).filter((r) => r && typeof r.stage === "string").map((r) => {
    const own = r.stage === OWN_STAGE, live = !r.ended_at;
    const usd = Number(r.usd);
    return {
      id: r.id, own, live, state: live ? "live" : "ended", badge: own ? "yours" : r.agent === "babysitter" ? "global agent" : null,
      name: own ? "your session" : r.agent && r.agent !== r.stage ? `${r.agent} · ${r.stage}` : r.stage,
      attach: live && r.terminal ? r.terminal : null,
      time: r.started_at ? when(r.started_at, now) : "?", at: r.started_at ?? "",
      cost: Number.isFinite(usd) && usd > 0 ? `$${usd.toFixed(2)}` : null,
    };
  });
  return list.sort((a, b) => (b.live - a.live) || (a.at < b.at ? 1 : a.at > b.at ? -1 : b.id - a.id));
}

// The "+ Session" button: the existing own-session mechanism (`factory chat <id>`), which runs the
// person's own claude in the ticket's worktree. Null where ownChat is, and while one is open
// (the tab shows Close instead). There is no choice of agent: the mechanism only starts claude.
export function newSession(ticket, rows, daemon = true) {
  const o = ownChat(ticket, chatSessions(rows, ticket), daemon);
  return o?.action === "open" ? { ...o, label: "+ Session" } : null;
}

// The composer's "To:" list: the live sessions it can type into, yours included (chatTarget
// routes the ticket's one live terminal, whoever's session it is).
export const composerTargets = (rows, ticket) => chatSessions(rows, ticket).filter((x) => x.live).map((x) => ({ id: x.id, label: x.label, own: x.own, terminal: x.terminal }));

// What the composer does with what you typed. /btw and /side open the side chat and never reach
// the agent; a lone "/" is dropped (it would open the terminal's menu and run its first command).
// Everything else goes to the terminal as typed, so any slash command (/model, /agents, a skill)
// is Claude's. `note`: a slash command or ! line, which the transcript logs as a note, not a message.
export function composerRoute(typed) {
  const text = (typed ?? "").trim();
  const aside = /^\/(?:btw|side)(?:\s+([\s\S]*))?$/.exec(text);
  if (aside) return { kind: "side", question: aside[1]?.trim() ?? "" };
  if (!text || text === "/") return { kind: "none" };
  return { kind: "send", text, note: /^[\/!]/.test(text) };
}

// The / picker. It shows while the composer holds a slash and one word, no space yet; the query is
// that word without the slash ("" for a lone "/"), else null (nothing to pick).
export const skillQuery = (typed) => (/^\/[^\s]*$/.test(typed ?? "") ? typed.slice(1) : null);

// `factory skills <id> --json` rows ({ name, kind, description }) narrowed to the query: names that
// start with it first (also after a "factory:" or plugin prefix), then names that contain it.
// Keeps the order it was given within each group. At most `max`.
export function filterSkills(skills, query, max = 8) {
  const q = String(query ?? "").toLowerCase();
  const rows = (skills ?? []).filter((s) => s && typeof s.name === "string");
  if (!q) return rows.slice(0, max);
  const rank = (s) => {
    const n = s.name.toLowerCase(), bare = n.slice(n.indexOf(":") + 1);
    return n.startsWith(q) || bare.startsWith(q) ? 0 : n.includes(q) ? 1 : 2;
  };
  return rows.filter((s) => rank(s) < 2).map((s, i) => [s, rank(s), i]).sort((a, b) => a[1] - b[1] || a[2] - b[2]).slice(0, max).map((x) => x[0]);
}

// What picking a skill puts in the composer: the slash command, a space after it for arguments.
export const skillFill = (skill) => `/${skill.name} `;

// The agent a ticket's `factory skills` call reads skills from: the session's own, none for yours
// (a plain claude, which loads only native skills).
export const skillsArgs = (ticket, session) => ["skills", String(ticket.id), ...(session && !session.own && session.agent ? ["--agent", session.agent] : []), "--json"];

// Your session opens idle (daemon/chat.ts gives it no prompt), so its transcript is empty at first.
export const OWN_READY = "Your session is ready. Type a message, or any Claude command: /model, /agents, a skill. Open in terminal for anything the chat can't show.";

// The chat's empty state when there's nothing to read yet.
export function chatEmpty(session, sessions, target) {
  if (!sessions.length) return "No agent session yet: the chat shows one once a stage starts.";
  if (session?.cloud) return "This session runs in the cloud: its transcript isn't on this machine.";
  if (!session?.file && !session?.claude) return "This session has no transcript recorded.";
  return target.terminal ? "Loading the conversation…" : "Reading the transcript…";
}

// ── phase 2: the sidebar as the thread list, and the Changes + ticket memory panel ──────────

// shared.json keys (per viewer). The Ticket page writes the view it shows; the sidebar reads it
// and, to open a ticket on Chat, asks for it ({ id, view, at }); the panel's open or closed.
export const VIEW_KEY = "factory.ticket.view";
export const OPEN_KEY = "factory.ticket.open";
export const PANEL_KEY = "factory.chat.panel";
export const PANEL_W = 360; // the panel's width: its six tabs fit on one row
export const PANEL_MIN = 920; // the page's width under which the panel folds away (the chat keeps 560)
export const PANEL_HINT = "⌘⌥0";

// Open unless this viewer closed it; shown only when the Chat view is wide enough beside it.
export const panelOpen = (v) => v !== false;
export const panelShown = (open, width) => Boolean(open) && !(width > 0 && width < PANEL_MIN);

// The digest, short: "Current state" first, then the other sections in order, at most three,
// each to three lines; "- none" lines are left out.
export function shortDigest(sections, max = 3, lines = 3) {
  const order = [...sections].sort((a, b) => (b.heading === "Current state") - (a.heading === "Current state"));
  return order.map((s) => ({ heading: s.heading, lines: s.body.split("\n").map((l) => l.trim()).filter((l) => l && !/^[-*]\s*none\.?$/i.test(l)).slice(0, lines).map((l) => cut(l, 160)) }))
    .filter((s) => s.lines.length).slice(0, max);
}

// What the panel shows. `diff`: diffFiles' answer ({ files, add, del, text }) or { error } or null
// while read; `memory`: { digest } | { error } | null while read (factory digest --json, as the
// Memory tab reads it); `digestView`/`activity` come from lib/ticketv2.js.
export function chatPanel({ ticket, diff, memory, daemon = true, now = Date.now(), events = 4 }) {
  const started = !["grooming", "queued"].includes(ticket.state);
  const changes = !started ? { note: "No changes: it hasn't started.", files: [], total: "" }
    : !daemon ? { note: "Sample data: a real ticket's changed files show here.", files: [], total: "" }
    : !diff ? { note: "Reading the diff…", files: [], total: "" }
    : diff.error ? { note: diff.error, files: [], total: "" }
    : !diff.files.length ? { note: "No changes yet.", files: [], total: "" }
    : { note: null, files: diff.files, total: diff.text };
  const v = memory && !memory.error ? digestView(memory.digest, ticket.id, now) : null;
  const digest = !daemon ? { note: "Sample data: a real ticket's digest shows here.", sections: [], age: null }
    : !memory ? { note: "Reading the digest…", sections: [], age: null }
    : memory.error ? { note: memory.error, sections: [], age: null }
    : v.state === "none" ? { note: "No digest yet.", sections: [], age: null }
    : { note: v.state === "inherited" ? `Inherited from #${memory.digest.from}.` : null, sections: shortDigest(v.sections), age: v.age };
  return { changes, digest, events: activity(ticket.events, now, events), actions: daemonActions(ticket.events, now, events) };
}
