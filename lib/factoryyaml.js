// A repo's factory.yaml for the Settings page's Overview cards. Pure. Herdr's mods have no YAML
// parser (the daemon uses Bun.YAML), so this reads the subset factory.yaml is written in: nested
// maps by indentation, block lists, flow maps and lists, quoted strings, comments. Anything it
// can't read is skipped, never thrown: a half-written file still shows what it can.

const scalar = (raw) => {
  const s = raw.trim();
  if (s === "" || s === "~" || s === "null") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (/^(".*"|'.*')$/.test(s)) return s.slice(1, -1);
  return s;
};

// `#` starts a comment at the line's start or after a space, outside quotes.
function stripComment(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === q) q = null; } else if (c === '"' || c === "'") q = c;
    else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

// Splits `a, b: [c, d], e` at top-level commas.
function splitTop(s) {
  const out = [];
  let depth = 0, q = null, cur = "";
  for (const c of s) {
    if (q) { if (c === q) q = null; cur += c; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") depth--;
    if (c === "," && depth === 0) { out.push(cur); cur = ""; } else cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

// The index of the `:` that ends a key (followed by a space or the end), outside quotes and brackets.
function colonAt(s) {
  let depth = 0, q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") depth--;
    else if (c === ":" && depth === 0 && (i === s.length - 1 || s[i + 1] === " ")) return i;
  }
  return -1;
}

function value(raw) {
  const s = raw.trim();
  if (s.startsWith("[") && s.endsWith("]")) return splitTop(s.slice(1, -1)).map(value);
  if (s.startsWith("{") && s.endsWith("}")) {
    const o = {};
    for (const part of splitTop(s.slice(1, -1))) {
      const i = colonAt(part.trim());
      if (i >= 0) o[scalar(part.trim().slice(0, i))] = value(part.trim().slice(i + 1));
    }
    return o;
  }
  return scalar(s);
}

export function parseYaml(text) {
  try {
    const lines = String(text ?? "").split("\n")
      .map((l) => stripComment(l.replace(/\s+$/, "")))
      .filter((l) => l.trim() !== "" && !/^---\s*$/.test(l))
      .map((l) => ({ indent: l.length - l.trimStart().length, body: l.trim() }));
    let at = 0;
    const block = (indent) => {
      if (at >= lines.length) return null;
      if (lines[at].body.startsWith("- ")) {
        const list = [];
        while (at < lines.length && lines[at].indent === indent && lines[at].body.startsWith("- ")) list.push(value(lines[at++].body.slice(2)));
        return list;
      }
      const map = {};
      while (at < lines.length && lines[at].indent === indent) {
        const { body } = lines[at++];
        const i = colonAt(body);
        if (i < 0) continue;
        const key = scalar(body.slice(0, i));
        const rest = body.slice(i + 1).trim();
        if (rest !== "") map[key] = value(rest);
        else if (at < lines.length && (lines[at].indent > indent || (lines[at].indent === indent && lines[at].body.startsWith("- ")))) map[key] = block(lines[at].indent);
        else map[key] = null;
      }
      return map;
    };
    const doc = lines.length ? block(lines[0].indent) : {};
    return doc && typeof doc === "object" && !Array.isArray(doc) ? doc : {};
  } catch {
    return {};
  }
}

const get = (doc, path) => path.split(".").reduce((o, k) => (o && typeof o === "object" ? o[k] : undefined), doc);

const list = (v) => (Array.isArray(v) ? (v.length ? v.join(", ") : null) : v);
const tokens = (v) => (v && typeof v === "object" && !Array.isArray(v)
  ? [v.input != null ? `${v.input} in` : null, v.output != null ? `${v.output} out` : null].filter(Boolean).join(" · ") || null
  : v);
const yesNo = (v) => (v === true || v === "on" || v === "yes" ? "yes" : v === false || v === "off" || v === "no" ? "no" : v);
const minutes = (v) => (v == null ? null : `${v} min`);
const times = (v) => (v == null ? null : `${v}×`);
// review.budget.per_pr is "400k/40k": input then output.
const perPr = (v) => {
  const m = typeof v === "string" ? v.match(/^(\S+)\/(\S+)$/) : null;
  return m ? `${m[1]} in · ${m[2]} out` : v;
};
const dot = (v) => (Array.isArray(v) ? v.join(" · ") : v);

// One entry per Overview card: its title, the key its link points at in factory.yaml, and its rows
// ([label, path in factory.yaml, how to show it]). A new card is one entry here.
export const CARDS = [
  { title: "Run", key: "max_running", rows: [["Max running", "max_running"], ["Harness", "defaults.harness"], ["Model", "defaults.model"], ["Effort", "defaults.effort"], ["Merge", "merge"]] },
  { title: "Budget", key: "budget", rows: [["Per ticket", "budget.per_ticket", tokens], ["Headroom", "budget.headroom", times], ["Per day", "budget.per_day", tokens], ["Per PR", "review.budget.per_pr", perPr]] },
  { title: "Grooming", key: "grooming", rows: [["Agent", "grooming.agent"], ["Blueprints", "grooming.blueprints", list], ["Questions", "grooming.questions", list]] },
  { title: "Ticket lead", key: "ticket_lead", rows: [["Enabled", "ticket_lead.enabled", yesNo], ["Idle after", "ticket_lead.idle_minutes", minutes], ["Escalates", "ticket_lead.escalate", list]] },
  { title: "Peer review", key: "review", rows: [["Queue", "review.queue", list], ["Blueprint", "review.blueprint"], ["Agent", "review.agent"], ["Levels", "review.levels", (v) => (v && typeof v === "object" ? Object.keys(v).join(" · ") : v)]] },
  { title: "Safety", key: "hard_stops", rows: [["Hard stops", "hard_stops", list], ["Quality floor", "quality_floor", list], ["Draft PRs", "pr.draft", yesNo], ["Learning", "learn", learning]] },
];

// "warm-up 8, pause above 85%", from the learn block; null when it sets neither.
function learning(v) {
  if (!v || typeof v !== "object") return null;
  const parts = [v.warmup_tickets != null ? `warm-up ${v.warmup_tickets}` : null, v.pause_above != null ? `pause above ${v.pause_above}` : null].filter(Boolean);
  return parts.length ? parts.join(", ") : null;
}

// The cards for a parsed factory.yaml: a row whose key is missing shows "-"; a card with no key set
// at all still shows, all "-", so a bare file reads as bare rather than broken.
export function overviewCards(doc, cards = CARDS) {
  return cards.map((c) => ({
    title: c.title,
    key: c.key,
    rows: c.rows.map(([k, path, fmt = dot]) => {
      const raw = get(doc, path);
      const v = raw == null ? null : fmt(raw);
      return { k, v: v == null || v === "" ? "-" : String(v) };
    }),
  }));
}
