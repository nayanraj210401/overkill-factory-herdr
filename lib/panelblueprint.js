// What the run panel's Blueprint tab draws (docs/prototypes/ticket-v2 bpPanel): stage rows, a parallel
// group as a bracket with a card per sub-step, an "after both" line, and the end step. Pure: the page
// (mods/factory-ticket/panel-blueprint.js) turns these rows into elements.

const TIME = /^\d+\s?(?:s|m|h|d)(?:\s?\d+\s?(?:s|m|h))?$/;
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

// "working · 4m" → { sub: "working", time: "4m" }; "4m · 2 rounds" → { sub: "2 rounds", time: "4m" }.
export function splitTime(text) {
  const parts = String(text ?? "").split(" · ").map((x) => x.trim()).filter(Boolean);
  const i = parts.findIndex((p) => TIME.test(p));
  if (i < 0) return { sub: parts.join(" · "), time: "" };
  const time = parts[i];
  return { sub: parts.filter((_, j) => j !== i).join(" · "), time };
}

// The state a row draws: done, now, todo, plus ask / park when the ticket is at it and waits on you.
export function rowState(state, kind) {
  if (state === "done") return "done";
  if (state === "now") return kind === "asks" ? "ask" : kind === "parked" ? "park" : "now";
  return "todo";
}
export const GLYPH = { done: "✓", now: "●", ask: "?", park: "⏸", todo: "○" };

// "triage 92%" from the ticket's events ("… runs the quick blueprint (92% sure)"), else "".
export function triageNote(t) {
  const e = [...(t?.events ?? [])].reverse().find((x) => /runs the \S+ blueprint/.test(x.text ?? "") && /(\d{1,3})\s?%/.test(x.text));
  const m = e?.text.match(/(\d{1,3})\s?%/);
  return m ? `triage ${m[1]}%` : "";
}

// strip: the page's phase rows ({ name, state, sub, branches? }); lanes: laneStates rows (label, gate, irreversible),
// same order as strip when the blueprint has a parallel group; else [].
// Returns { head: { text, right }, rows } where a row is
//   { type: "stage", id, name, sub, time, state }
//   { type: "group", id, label, subs: [{ id, name, sub, time, state }] }
//   { type: "after", text }
export function blueprintRows({ strip = [], lanes = [], kind = null, blueprint = null, ticket = null } = {}) {
  const rows = [];
  const lastIdx = strip.length - 1;
  strip.forEach((s, i) => {
    const lane = lanes.length === strip.length ? lanes[i] : null;
    const state = rowState(s.state, kind);
    const { sub: base, time } = splitTime(s.sub);
    const gate = lane?.gate === "human" ? "waits for you" : null;
    const title = lane?.label ? `${cap(s.name)} · ${lane.label}` : cap(s.name);
    const sub = [base, s.state !== "done" && s.state !== "now" ? [lane?.irreversible ? "can't be undone" : null, gate].filter(Boolean).join(" · ") : null].filter(Boolean).join(" · ");
    if (s.branches?.length) {
      const subs = s.branches.map((b) => {
        const bs = rowState(b.state, kind);
        return { id: b.id, name: b.name, sub: [b.who, bs === "now" ? "working" : bs === "done" ? "done" : bs === "ask" ? "asks you" : bs === "park" ? "parked" : "waiting"].filter(Boolean).join(" · "), time: "", state: bs };
      });
      rows.push({ type: "stage", id: s.name, name: title, sub: `${subs.length} in parallel`, time, state, group: true });
      rows.push({ type: "group", id: s.name, label: subs.length === 2 ? "parallel · both must finish" : `parallel · all ${subs.length} must finish`, subs });
      if (i < lastIdx) rows.push({ type: "after", text: `↳ then, after ${subs.length === 2 ? "both" : "all"}` });
    } else {
      rows.push({ type: "stage", id: s.name, name: title, sub, time, state, end: i === lastIdx && lastIdx > 0 });
    }
  });
  const right = [blueprint ?? ticket?.blueprint, triageNote(ticket)].filter(Boolean).join(" · ");
  return { head: { text: "Blueprint", right }, rows };
}
