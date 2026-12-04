// What an action key asks before it changes anything. Pure, so it's tested: each
// returns { error } (shown as a toast) or the factory-ask dialog's props, whose
// `args` are the `factory` CLI command to run when you confirm. With `input`, the
// dialog has a text box and what you type is the command's last argument.
import { compact } from "./model.js";

// `n` needs no ticket. The new one starts at once, as tickets do after grooming.
// The note is the owner's own words: it outweighs the factory's prompts in every brief.
export function newAsk() {
  return {
    title: "New ticket",
    detail: "The triage agent grooms it first; it starts on its own once nothing is left to ask.",
    inputs: [
      { key: "goal", label: "Issue link, #number, or a one-line goal", value: "", hint: "An issue keeps its number; a goal gets one from 10000.", required: true },
      { key: "note", label: "A note for the agents (optional)", value: "", hint: "Your words outweigh the factory's prompts: what it answers, the agents won't ask again." },
    ],
    confirm: "Create",
    args: ["new", "@goal", "--note", "@note"],
    done: "Ticket added; grooming it",
  };
}

export function mergeAsk(ticket) {
  if (!ticket) return { error: "No ticket selected" };
  if (ticket.state === "ready" && !ticket.pr) return { // a research ticket at its human gate
    title: `Accept #${ticket.id}?`,
    detail: `#${ticket.id} ${ticket.title} is done as it stands. Use Send back instead to have research run again.`,
    confirm: "Accept",
    args: ["accept", String(ticket.id)],
    done: `#${ticket.id} accepted`,
  };
  if (ticket.state !== "ready") return { error: `#${ticket.id} has no PR ready to merge` };
  return {
    title: `Merge PR #${ticket.pr.number}?`,
    detail: `Merges #${ticket.id} ${ticket.title} on GitHub (factory.yaml's merge_method, squash by default) and marks the ticket merged. A draft PR is marked ready first.`,
    confirm: "Merge",
    args: ["merge", String(ticket.id)],
    done: `#${ticket.id} merged`,
  };
}

export function sendBackAsk(ticket) {
  if (!ticket) return { error: "No ticket selected" };
  if (ticket.state !== "ready") return { error: `#${ticket.id} has no PR ready to send back` };
  return {
    title: ticket.pr ? `Send PR #${ticket.pr.number} back` : `Send #${ticket.id} back to research`,
    detail: ticket.pr ? `#${ticket.id} ${ticket.title} goes back to its fix stage. The PR stays open and gets the new commits.` : `#${ticket.id} ${ticket.title} goes back to the stage that failed the gate, with your note.`,
    input: { label: "What to change", value: "", hint: "Saved in the ticket's REVIEW.md for the agent." },
    confirm: "Send back",
    args: ["send-back", String(ticket.id)],
    done: `#${ticket.id} sent back`,
  };
}

// A ticket waiting on a question nobody's terminal is asking now: parked on one (older code,
// a cloud session), or grooming with questions its triager left. `u` talks it through.
export const talkable = (ticket) => !!ticket && !(ticket.needs?.kind === "attention" && ticket.terminal)
  && ((ticket.state === "parked" && (ticket.questions?.length ?? 0) > 0) || (ticket.state === "grooming" && ticket.needs?.kind === "question" && !ticket.terminal));

// u: questions are answered in an agent's own terminal, never in a box. An agent waiting on you
// now: its terminal ({ terminal }, as e). A question with no live session: talk it through, a fresh
// session of the same stage that asks you first; the dialog only confirms, and its terminal opens
// once it starts (peek). A park that isn't a question (retries used up, a hard stop): a note for the
// stage it stopped at, which runs again.
export function answerAsk(ticket) {
  if (!ticket) return { error: "No ticket selected" };
  if (ticket.terminal && (ticket.needs?.kind === "attention" || (ticket.state === "grooming" && ticket.needs?.kind === "question"))) return { terminal: ticket.terminal };
  if (talkable(ticket)) {
    const who = ticket.state === "grooming" ? "triage" : ticket.stage ?? "its stage";
    return {
      title: `Talk #${ticket.id} through`,
      detail: `${ticket.needs?.text ?? "It waits on a question."} A fresh ${who} session starts and asks you in its terminal, which opens here; your answer there is the answer.`,
      confirm: "Talk it through",
      args: ["talk", String(ticket.id), "--json"],
      peek: true,
      done: `#${ticket.id}: the ${who} agent is asking you`,
    };
  }
  if (ticket.state !== "parked") return { error: `#${ticket.id} isn't waiting for an answer` };
  return {
    title: `Answer #${ticket.id}`,
    detail: ticket.needs?.text ?? "It stopped.",
    input: { label: "A note for the agent", value: "", hint: "Saved in the ticket's GATES.md; the stage it stopped at runs again." },
    confirm: "Answer and restart",
    args: ["answer", String(ticket.id)],
    done: `#${ticket.id} restarted`,
  };
}

// The V2 Ticket page's inline answer on a ticket waiting with no session: what you typed, in the
// same dialog and `factory answer` as u's answer box, so you confirm it before the stage restarts.
export function answerResumeAsk(ticket, text) {
  if (!ticket) return { error: "No ticket selected" };
  const own = (text ?? "").trim();
  if (!own) return { error: "Type an answer first" };
  if (ticket.state !== "parked" && !(ticket.state === "grooming" && ticket.needs?.kind === "question")) return { error: `#${ticket.id} isn't waiting for an answer` };
  const grooming = ticket.state === "grooming";
  return {
    title: `Answer #${ticket.id}`,
    detail: ticket.needs?.text ?? "It stopped.",
    input: { label: grooming ? "Your answer" : "A note for the agent", value: own, hint: grooming ? "Answers the first open question; A2: … answers another." : "Saved in the ticket's GATES.md; the stage it stopped at runs again." },
    confirm: grooming ? "Answer" : "Answer and restart",
    args: ["answer", String(ticket.id)],
    done: grooming ? `#${ticket.id} answered` : `#${ticket.id} restarted`,
  };
}

// x on a parked ticket (V2 Ticket page): close it. Its worktrees go; the branch and notes stay.
export function dropAsk(ticket) {
  if (!ticket) return { error: "No ticket selected" };
  if (["merged", "closed"].includes(ticket.state)) return { error: `#${ticket.id} is ${ticket.state} already` };
  return {
    title: `Close #${ticket.id}?`,
    detail: `${ticket.title}: it is closed and its worktrees are removed (one with uncommitted work stays). The branch and the ticket's notes stay.`,
    confirm: "Close", args: ["drop", String(ticket.id)], done: `#${ticket.id} closed`,
  };
}

// The terminal `factory talk --json` started, for the dialog to open: its last JSON line.
export function terminalOf(stdout) {
  for (const line of String(stdout ?? "").trim().split("\n").reverse()) {
    try { return JSON.parse(line).terminal ?? null; } catch {}
  }
  return null;
}

// g: grooming again, for a ticket that hasn't started. A fresh triager asks in its terminal;
// unanswered questions from before are withdrawn.
export function regroomAsk(ticket) {
  if (!ticket) return { error: "No ticket selected" };
  if (!["grooming", "queued"].includes(ticket.state)) return { error: `#${ticket.id} has started; only a ticket that hasn't started is groomed again` };
  if (ticket.state === "grooming" && ticket.terminal) return { error: `#${ticket.id} is being groomed now; e opens its terminal` };
  return {
    title: `Groom #${ticket.id} again?`,
    detail: `${ticket.title}: a fresh triage agent reads it again and asks you in its terminal. Questions nobody answered yet are withdrawn.`,
    confirm: "Groom again", args: ["groom", String(ticket.id)], done: `#${ticket.id} is being groomed again`,
  };
}

// ⇧C: the ticket's work goes to a Claude Code cloud session; the factory loses sight of it.
export function cloudAsk(ticket) {
  if (!ticket) return { error: "No ticket selected" };
  if (ticket.where === "cloud") return { error: `#${ticket.id} is in the cloud already; ⇧L brings it back` };
  if (ticket.state !== "running") return { error: `#${ticket.id} is ${ticket.state}; only a running ticket moves to the cloud` };
  return {
    title: `Move #${ticket.id} to the cloud?`,
    detail: `${ticket.title}: its agent stops, the work so far is committed with a handoff and pushed, and claude --cloud carries on from ${ticket.stage ?? "its stage"}. The factory can't watch it there; ⇧L brings it back.`,
    confirm: "Move to cloud", args: ["cloud", String(ticket.id)], done: `#${ticket.id} is in the cloud`,
  };
}

// The row menu's Rename: a box holding the current title; what you type is `factory rename`'s last argument.
export function renameAsk(ticket) {
  if (!ticket) return { error: "No ticket selected" };
  return {
    title: `Rename #${ticket.id}`,
    detail: "The new title shows on every list, the ticket's STATUS.md and the agents' next briefs.",
    input: { label: "Title", value: ticket.title, hint: "One line" },
    confirm: "Rename", args: ["rename", String(ticket.id)], done: `#${ticket.id} renamed`,
  };
}

// The row menu's Open in IDE: `factory open <id>` opens the ticket's worktree in the default IDE
// (Config > Editors); with none set the CLI's error names the choices.
export function ideAsk(ticket) {
  if (!ticket) return { error: "No ticket selected" };
  if (["grooming", "queued"].includes(ticket.state)) return { error: `#${ticket.id} hasn't started; no worktree yet` };
  return {
    title: `Open #${ticket.id} in your IDE?`,
    detail: `${ticket.title}: its worktree opens in the default IDE from Config > Editors.`,
    confirm: "Open", args: ["open", String(ticket.id)], done: `#${ticket.id} opened in your IDE`,
  };
}

// The row menu's Settle: `factory settle <id>` closes the ticket from what GitHub says of its PRs.
export function settleAsk(ticket) {
  if (!ticket) return { error: "No ticket selected" };
  if (["merged", "closed"].includes(ticket.state)) return { error: `#${ticket.id} is ${ticket.state} already` };
  if (ticket.state === "running") return { error: `#${ticket.id} is running; pause it first` };
  if (ticket.where === "cloud") return { error: `#${ticket.id} is in the cloud; bring it back first` };
  return {
    title: `Settle #${ticket.id}?`,
    detail: `${ticket.title}: marked done from what GitHub says of its PRs (merged, or closed). It stops watching them and removes the worktrees; the branch stays. Refused while a PR is still open.`,
    confirm: "Settle", args: ["settle", String(ticket.id)], done: `#${ticket.id} settled`,
  };
}

// Home's button: every running ticket that works here goes to the cloud at once.
export function cloudAllAsk(tickets) {
  const ids = tickets.filter((t) => t.state === "running" && t.where === "local").map((t) => t.id);
  if (!ids.length) return { error: "No ticket is running here" };
  return {
    title: `Move ${ids.length === 1 ? "the running ticket" : `all ${ids.length} running tickets`} to the cloud?`,
    detail: `${ids.map((id) => `#${id}`).join(", ")}: each agent stops, its work so far is committed with a handoff and pushed, and claude --cloud carries on. The factory can't watch them there; ⇧L brings one back.`,
    confirm: "Move to cloud", args: ["cloud", "--all"], done: `${ids.length === 1 ? `#${ids[0]} is` : `${ids.length} tickets are`} in the cloud`,
  };
}

// ⇧L: fetch what the cloud session pushed and resume here.
export function localAsk(ticket) {
  if (!ticket) return { error: "No ticket selected" };
  if (ticket.where !== "cloud") return { error: `#${ticket.id} isn't in the cloud` };
  return {
    title: `Bring #${ticket.id} back?`,
    detail: `Stop the cloud session at a step first. The branch is fetched, its RESULT.md becomes the ticket's handoff and evidence, and a fresh local session carries on.`,
    confirm: "Bring back", args: ["local", String(ticket.id)], done: `#${ticket.id} is back`,
  };
}

// `p` toggles: a running ticket pauses (its agent stops), a paused one resumes.
export function pauseAsk(ticket) {
  if (!ticket) return { error: "No ticket selected" };
  if (ticket.state === "paused") return {
    title: `Resume #${ticket.id}?`,
    detail: `${ticket.title} reruns ${ticket.stage ?? "its stage"} in a fresh session.`,
    confirm: "Resume", args: ["resume", String(ticket.id)], done: `#${ticket.id} resumed`,
  };
  if (ticket.state !== "running") return { error: `#${ticket.id} is ${ticket.state}; only a running ticket pauses` };
  return {
    title: `Pause #${ticket.id}?`,
    detail: `${ticket.title} stops at ${ticket.stage ?? "its stage"}${ticket.terminal ? `, and its agent in ${ticket.terminal} is ended` : ""}. Resume (p) reruns that stage in a fresh session.`,
    confirm: "Pause", args: ["pause", String(ticket.id)], done: `#${ticket.id} paused`,
  };
}

// `f`: the person forces a started ticket into any stage of its blueprint.
export function forceAsk(ticket) {
  if (!ticket) return { error: "No ticket selected" };
  if (!["running", "parked", "paused", "ready"].includes(ticket.state)) return { error: `#${ticket.id} is ${ticket.state}; only a started ticket takes an override` };
  return {
    title: `Override #${ticket.id}?`,
    detail: `${ticket.title} is at ${ticket.stage ?? "its stage"}. Name the stage to force it into (any stage, checks and gates included). It is logged and the PR says so. In a terminal, factory skip jumps to the next stage.`,
    input: { label: "Stage to force", value: "", hint: "A stage name from its blueprint, e.g. implement" },
    confirm: "Override",
    args: ["force", String(ticket.id)],
    done: `#${ticket.id} overridden`,
  };
}

export function budgetAsk(ticket) {
  if (!ticket) return { error: "No ticket selected" };
  if (ticket.state === "merged" || ticket.state === "closed") return { error: `#${ticket.id} is ${ticket.state}; its budget is final` };
  const { budget: b, tokens: u } = ticket;
  return {
    title: `Budget for #${ticket.id}`,
    detail: `${ticket.title} has used ${compact(u.input)} in, ${compact(u.output)} out.`,
    input: { label: "Tokens in / out", value: `${compact(b.input)}/${compact(b.output)}`, hint: "Input tokens, or in/out: 3M, 3M/200k" },
    confirm: "Save",
    args: ["budget", String(ticket.id)],
    done: `#${ticket.id}'s budget changed`,
  };
}

// `z` on Config: drop the selected override, so new tickets use the file's value again.
export function undoOverrideAsk(override) {
  if (!override) return { error: "No override selected" };
  return {
    title: `Undo ${override.key}?`,
    detail: `Tickets that start from now on use ${override.file ?? "the file's value"} again, not ${override.value}. Tickets already running keep the settings they started with.`,
    confirm: "Undo", args: ["learn", "undo", override.key], done: `${override.key} is back to the file's value`,
  };
}

// The CLI runs against the very folder the window shows: <home>/<name>/status.json.
// `env` sets FACTORY_HOME, since exec takes no environment.
export function cliCommand(cli, root, args) {
  const parts = root.split("/").filter(Boolean);
  const name = parts.pop();
  return { command: "env", args: [`FACTORY_HOME=/${parts.join("/")}`, ...cli, ...args, "--name", name] };
}

// The CLI args a confirm dialog runs: "@key" tokens stand for the typed boxes (an empty optional
// one drops itself and the flag before it); the old single-input dialog appends its text last.
export function askArgs(args, inputs, texts, legacy) {
  if (legacy) return [...args, (texts.input ?? "").trim()];
  if (!inputs.length) return args;
  const out = [];
  args.forEach((a, i) => {
    const key = typeof a === "string" && a.startsWith("@") ? a.slice(1) : null;
    if (!key) return out.push(a);
    const v = (texts[key] ?? "").trim();
    if (v) out.push(v);
    else if (i > 0 && String(args[i - 1]).startsWith("--")) out.pop();
  });
  return out;
}
