// The Issues page's model (ticket #10019): status.json's `issues` (the data layer, lib/prs.js),
// your open assigned ones, searched and filtered. Pure, so the page and `node --test` share it.
import { age } from "./prlist.js";
import { newAsk } from "./actions.js";

export { age };
export const CHIPS = ["Not queued", "Has ticket"];
export const key = (i) => `${i.repo}#${i.number}`;

// An issue-born ticket takes the issue's number as its id, so a ticket with that id is the link; a
// PR that closes the issue (the data layer's own link) counts too.
export const fromStatus = (issues, tickets) =>
  (issues ?? []).map((i) => ({ ...i, ticket: i.ticket ?? (tickets ?? []).find((t) => t.id === i.number)?.id ?? null }));

const CHIP_TEST = { "Not queued": (i) => i.ticket == null, "Has ticket": (i) => i.ticket != null };

// Search matches title, #number, author and labels; `label:bug` matches labels only.
export function matches(i, q, chips) {
  const s = (q ?? "").trim().toLowerCase();
  if (s) {
    const m = s.match(/^label:(.*)$/);
    const hay = m ? i.labels.join(" ") : `${i.title} #${i.number} ${i.author ?? ""} ${i.labels.join(" ")}`;
    if (!hay.toLowerCase().includes(m ? m[1].trim() : s)) return false;
  }
  return [...(chips ?? [])].every((c) => CHIP_TEST[c]?.(i) ?? true);
}

export const shapeIssues = (rows, { q = "", chips = [] } = {}) =>
  rows.filter((i) => matches(i, q, chips)).sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")));

// "Send to factory": `factory new <issue link>`, which checks the issue is open and not yet a
// ticket, and creates it in grooming (daemon/intake.ts newTicket). The link, not #N: the shown
// factory may hold several repos.
export const sendAsk = (i) => ({
  title: `Send #${i.number} to the factory`,
  detail: `${i.title}. The triage agent grooms it first; it starts on its own once nothing is left to ask.`,
  confirm: "Send to factory",
  args: ["new", i.url],
  done: `Issue #${i.number} sent; grooming it`,
});

// "Edit as a goal": the add-ticket dialog with the issue's title as the goal.
export const goalAsk = (i) => {
  const a = newAsk();
  return { ...a, inputs: a.inputs.map((x) => (x.key === "goal" ? { ...x, value: i.title } : x)) };
};
