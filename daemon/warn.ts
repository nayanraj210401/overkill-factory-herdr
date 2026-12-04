// Budget warnings (plan: Observer, Budget warnings). Before a ticket's budget or a plan window is
// used up, one event says so: `budget-80` for a ticket, `plan-window-80` (about no ticket) for the
// 5-hour or weekly window. Each fires once: a ticket per budget (raise it and it warns again at
// the new one), a window per reset time (the next window warns again). What was warned is in meta.
import type { Database } from "bun:sqlite";
import { getMeta, setMeta } from "./db.ts";
import { budgetCap } from "./away.ts";
import { budgetUse } from "./budget.ts";
import { emit } from "./events.ts";
import { readFactory } from "./runner.ts";
import { planFile, readPlan, usedNow, type Window } from "./planline.ts";

export const WARN_AT = 0.8;

// budget.warn_at / plan.warn_at as a share: 0.8, 80 or "80%". Unset or unreadable: 0.8.
export function warnAt(repo: string, section: "budget" | "plan"): number {
  return parseShare((readFactory(repo) as any)[section]?.warn_at);
}

export function parseShare(v: unknown): number {
  const n = parseFloat(String(v));
  if (v == null || !(n > 0)) return WARN_AT;
  return String(v).includes("%") || n > 1 ? n / 100 : n;
}

const pct = (n: number) => `${Math.round(n * 100)}%`;
const hhmm = (iso: string) => { const d = new Date(iso); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };

// Running tickets that have crossed `warn` of their budget (the away cap counts when it is lower)
// and weren't warned at this budget: one budget-80 event each. Returns the tickets warned.
export function warnBudgets(db: Database, o: { repo: string; now: string; warn?: number }): number[] {
  const warn = o.warn ?? warnAt(o.repo, "budget");
  const cap = budgetCap(db, o.repo);
  const rows = db.query("SELECT id, tokens_in, tokens_out, budget_in, budget_out FROM tickets WHERE state = 'running'").all() as any[];
  const warned: number[] = [];
  for (const t of rows) {
    const use = budgetUse(t, cap);
    if (use.frac < warn) continue;
    const key = `budget_warned:${t.id}`;
    const level = `${Math.min(t.budget_in, cap?.input ?? Infinity)}/${Math.min(t.budget_out, cap?.output ?? Infinity)}`;
    if (getMeta(db, key) === level) continue;
    emit(db, { ticket: t.id, kind: "budget-80", text: `#${t.id} used ${pct(use.frac)} of its budget (${use.text})`, at: o.now });
    setMeta(db, key, level);
    warned.push(t.id);
  }
  return warned;
}

// The 5-hour and weekly windows in plan.json that have crossed `warn` now: one plan-window-80
// event per window, once for each reset time. Returns the windows warned.
export function warnPlan(db: Database, o: { repo: string; now: string; warn?: number; file?: string }): string[] {
  const warn = o.warn ?? warnAt(o.repo, "plan");
  const r = readPlan(o.file ?? planFile());
  const at = new Date(o.now);
  const warned: string[] = [];
  for (const [key, label, w] of [["five_hour", "5h", r?.five_hour], ["seven_day", "weekly", r?.seven_day]] as [string, string, Window | null | undefined][]) {
    const used = usedNow(w, at);
    if (used == null || used < warn) continue;
    const meta = `plan_warned:${key}`, reset = w!.resets_at ?? "unknown";
    if (getMeta(db, meta) === reset) continue;
    emit(db, { ticket: null, kind: "plan-window-80", text: `${label} plan window at ${pct(used)}${w!.resets_at ? `, resets ${hhmm(w!.resets_at)}` : ""}`, at: o.now });
    setMeta(db, meta, reset);
    warned.push(label);
  }
  return warned;
}
