// The daemon's log: an ISO date-time on every line, a repeat of the same message
// (ids and numbers aside) once an hour at most, and daemon.log capped by copy-truncate,
// since launchd holds the file open for stdout.
import { copyFileSync, existsSync, renameSync, statSync, truncateSync } from "node:fs";

export const MAX_BYTES = 5 * 1024 * 1024;
export const KEEP = 3;
const REPEAT_MS = 60 * 60 * 1000;

// "#12 didn't start: x 3" and "#12 didn't start: x 4" are the same message; "#13 …" is another ticket's.
const sameness = (s: string) => s.replace(/#(\d+)|\d+/g, (m, id) => (id ? m : "0"));

export function rotate(file: string, max = MAX_BYTES, keep = KEEP) {
  if (!existsSync(file) || statSync(file).size <= max) return false;
  for (let i = keep - 2; i >= 1; i--) if (existsSync(`${file}.${i}`)) renameSync(`${file}.${i}`, `${file}.${i + 1}`);
  copyFileSync(file, file + ".1");
  truncateSync(file, 0);
  return true;
}

export function daemonLog(out: (s: string) => void, o: { file?: string; now?: () => number; max?: number } = {}) {
  const now = o.now ?? Date.now;
  const seen = new Map<string, number>();
  let checked = 0;
  return (msg: string) => {
    const t = now();
    const key = sameness(msg);
    if (t - (seen.get(key) ?? -Infinity) < REPEAT_MS) return;
    seen.set(key, t);
    if (seen.size > 2000) for (const [k, at] of seen) if (t - at >= REPEAT_MS) seen.delete(k);
    out(`${new Date(t).toISOString()} ${msg}`);
    if (o.file && t - checked >= 60_000) { checked = t; try { rotate(o.file, o.max); } catch {} }
  };
}
