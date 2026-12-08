// The candidate pool (docs/scripts-plan.md "The candidate pool"): a candidate is a function a script could be.
// A strategy reads recorded work and proposes candidates; the pool (pool.ts) merges them.
import type { Database } from "bun:sqlite";

export const STRATEGIES = ["window", "repeat"] as const;
export type StrategyName = (typeof STRATEGIES)[number];
export const SPANS = ["calls", "stage", "turn"] as const;
export const STATES = ["new", "asked", "building", "dismissed", "replaced"] as const;
export type CandidateState = (typeof STATES)[number];

export type Param = { name: string; example: string };
// One occurrence: the calls (first to last) a ticket's session made, the values its params took, and the output those calls returned.
export type Evidence = { ticket: number; session: number | null; first: string; last: string; params: Record<string, string>; output_bytes: number };
export type Estimate = { calls: number; output_kb: number; confidence: "high" | "medium" | "low"; dependent: boolean };

export type Candidate = {
  intent: string; params: Param[]; output: string; span: (typeof SPANS)[number];
  evidence: Evidence[]; estimate: Estimate; found_by: string[]; state: CandidateState;
};
export type StoredCandidate = Candidate & { id: number; request: number | null; first_seen_at: string; updated_at: string };

export type Strategy = (db: Database) => Candidate[];
