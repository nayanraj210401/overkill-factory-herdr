// The Config page's Updates bar: what to say about the factory's own checkout and about Herdr,
// as plain data the view draws. Pure (no herdr import), so tests/updates.test.mjs runs it.
// The checks themselves stay in the view: the factory's is the CLI's `update --check --json`,
// Herdr's is app.check_updates, read back from updates().

// "1.2.3" → numbers to compare: is the note's version newer than the running app's?
const parts = (v) => String(v ?? "").split(".").map((n) => Number.parseInt(n, 10) || 0);
export const newer = (a, b) => {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) > (y[i] ?? 0)) return true;
    if ((x[i] ?? 0) < (y[i] ?? 0)) return false;
  }
  return false;
};

// "2026-11-27T…" → "Nov 27", the build date.
export const day = (iso) => new Date(iso).toString().slice(4, 10);

// What herdr's updates() gives when it has nothing yet.
export const NO_UPDATES = { app: { version: "?", ready: null, updates: true }, notes: [], core: { version: null, managed: null, ready: null, updating: false, error: null }, checks: true, checked: null, checking: false };

// `update --check --json`'s exec result → the check ({ commit, upToDate, behind, commits }) or { error }.
export function parseCheck(r) {
  let check = null;
  if (r?.code === 0) { try { check = JSON.parse(String(r.stdout).trim()); } catch {} }
  return check?.commit != null ? check : { error: String(r?.stderr || r?.stdout || "the check failed").replace(/^factory: /, "").trim() };
}

const plural = (n) => `${n} commit${n === 1 ? "" : "s"} behind`;

// The factory's half of the bar. `f` is status.json's factory block, `result` the last check
// (null before one), `busy` while the CLI is out. behind is 0 unless the check found commits.
export function factoryState({ f, result, busy }) {
  const commit = result?.commit ?? f?.build?.commit ?? null;
  const base = { commit, busy: false, behind: 0, error: false, checked: Boolean(result) };
  if (busy) return { ...base, text: "checking…", busy: true };
  if (result?.error) return { ...base, text: result.error, error: true };
  if (result?.upToDate) return { ...base, text: "up to date" };
  if (result) return { ...base, text: plural(result.behind ?? 0), behind: result.behind ?? 0 };
  return { ...base, text: f ? "not checked" : "no factory yet" };
}

// Herdr's half. `source`: a build from source never updates.
export function herdrState(u) {
  const source = u.app.updates === false;
  let text;
  if (u.checking) text = "checking…";
  else if (u.app.ready) text = `${u.app.version} ready — restart to update`;
  else if (source) text = "build from source — never updates";
  else if (u.checks && u.checked) text = "up to date";
  else text = u.checks ? "never checked" : "checks are off for this build";
  return { text, checking: Boolean(u.checking), source, ready: Boolean(u.app.ready), checked: Boolean(u.checked), version: u.app.version };
}

// Notes newer than the running app: one headline each.
export const herdrNotes = (u) => (u.notes ?? []).filter((n) => newer(n.version, u.app.version)).map((n) => n.items?.[0]?.headline ?? n.version);

// The line after "Updates": "Factory e901ef6 · 2 commits behind · Herdr 0.9.2 · up to date".
export const summary = (fs, hs) => `Factory ${fs.commit ? `${fs.commit} · ` : ""}${fs.text} · Herdr ${hs.version} · ${hs.text}`;

// The bar's one check button.
export const checkLabel = (fs, hs) => (fs.checked || hs.checked ? "Check again" : "Check for updates");

// INSTALLED, as the About popup showed it: [label, line] rows.
export function installedRows(f, u) {
  const build = f ? `${f.build ? `${f.build.commit} · ${day(f.build.date)}` : "unknown build"}${f.schema ? ` · schema ${f.schema}` : ""}` : "no factory yet";
  const app = `${u.app.version}${u.app.ready ? " · ready to restart" : ""}${u.app.updates === false ? " · build from source — never updates" : ""}`;
  const core = u.core?.version ? `${u.core.version}${u.core.managed ? ` · managed by ${u.core.managed}` : ""}${u.core.ready ? " · ready to restart" : ""}${u.core.error ? ` · ${u.core.error}` : ""}` : "not found";
  return [["Factory", build], ["Herdr", app], ["herdr-core", core]];
}

// The commits a behind check lists: up to 3, "short subject".
export const behindCommits = (result) => (result?.commits ?? []).slice(0, 3).map((c) => `${c.short} ${c.subject}`);

// The confirm the update goes through (factory-ask): unchanged from the popup.
export const UPDATE_ASK = {
  title: "Update the factory?",
  detail: "Backs up every factory database, fast-forwards the daemon's checkout to origin/develop, resyncs the mods (scripts/sync.sh), and reinstalls the service. A checkout with uncommitted changes refuses.",
  confirm: "Update",
  args: ["update", "--run", "--json"],
  done: "Factory updated",
  timeout: 300000,
};
