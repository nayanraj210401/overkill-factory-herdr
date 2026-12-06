// The factory CLI's read-only answers on sample data (status.source "fixture"): `factory diff`,
// `ready`, `digest --json`, `sessions --json` and `files --json` come from files in the ticket's
// sample folder (fixtures/acme-api/tickets/<id>/cli/). Pure: `read(rel)` is the caller's reader
// (a path under the ticket's folder, resolving to text or null). Every other command is "not in the sample".
export const SAMPLE_CLI = { diff: "cli/diff.patch", ready: "cli/ready.txt", digest: "cli/digest.json", sessions: "cli/sessions.json", files: "cli/files.json" };
export const NOT_SAMPLE = "factory: not available on sample data";

// `args`: the CLI's arguments (["sessions", "412", "--json"]); `root`: the factory folder, so a session's
// transcript (relative in the file) comes out as the path the chat reads.
export async function sampleCli(args, read, root = "") {
  const [cmd, id] = args;
  const rel = SAMPLE_CLI[cmd];
  if (!rel || !/^\d+$/.test(String(id ?? ""))) return { code: 1, stdout: "", stderr: NOT_SAMPLE };
  const text = await read(`tickets/${id}/${rel}`);
  if (text == null) return cmd === "sessions" ? { code: 0, stdout: "[]", stderr: "" } : { code: 1, stdout: "", stderr: `factory: no sample ${cmd} for #${id}` };
  if (cmd !== "sessions") return { code: 0, stdout: text, stderr: "" };
  let rows = [];
  try { rows = JSON.parse(text); } catch {}
  const abs = (f) => (typeof f === "string" && !f.startsWith("/") ? `${root}/tickets/${id}/${f}` : f);
  return { code: 0, stdout: JSON.stringify((Array.isArray(rows) ? rows : []).map((r) => ({ ...r, transcript: abs(r.transcript) }))), stderr: "" };
}
