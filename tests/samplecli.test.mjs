import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { sampleCli, NOT_SAMPLE } from "../lib/samplecli.js";
import { chatSessions, sessionRows } from "../lib/ticketchat.js";
import { Transcript } from "../mods/factory-chat/chat/parse.js";
import { diffFiles, readyRules } from "../lib/ticketv2.js";

const DIR = "fixtures/acme-api";
const read = async (rel) => (existsSync(`${DIR}/${rel}`) ? readFileSync(`${DIR}/${rel}`, "utf8") : null);
const ids = JSON.parse(readFileSync(`${DIR}/status.json`, "utf8")).tickets.map((t) => t.id);

test("sample sessions rows carry the absolute transcript path, and a ticket without any has none", async () => {
  const r = await sampleCli(["sessions", "412", "--json"], read, "/home/factory-data/acme-api");
  const rows = JSON.parse(r.stdout);
  assert.equal(r.code, 0);
  assert.equal(rows[0].transcript, "/home/factory-data/acme-api/tickets/412/transcripts/groom-1.jsonl");
  assert.deepEqual(JSON.parse((await sampleCli(["sessions", "418", "--json"], read, "/r")).stdout), []);
});

test("412's sessions: groom, plan, two implements (one live) and one of yours", async () => {
  const rows = JSON.parse((await sampleCli(["sessions", "412", "--json"], read, "/r")).stdout);
  const list = sessionRows(rows);
  assert.deepEqual(list.map((x) => x.name).sort(), ["builder · implement", "builder · implement", "planner · plan", "triage · groom", "your session"]);
  assert.equal(list.filter((x) => x.badge === "yours").length, 1);
  assert.equal(list[0].live, true);
  assert.equal(chatSessions(rows, { terminal: "t7" }).find((x) => x.live).stage, "implement");
});

test("every sample transcript parses into a chat: messages, replies and tool rows", async () => {
  for (const id of ids) {
    const rows = JSON.parse((await sampleCli(["sessions", String(id), "--json"], read, "/r")).stdout);
    for (const r of rows) {
      const file = r.transcript.replace(/^\/r\//, `${DIR}/`);
      assert.ok(existsSync(file), file);
      const t = new Transcript("claude");
      for (const l of readFileSync(file, "utf8").split("\n").filter(Boolean)) t.feed(l);
      const kinds = new Set(t.entries.map((e) => e.kind));
      assert.ok(kinds.has("user") && kinds.has("assistant"), `${file}: ${[...kinds]}`);
    }
  }
});

test("the sample diff, ready rules and digest read like the CLI's", async () => {
  const d = diffFiles((await sampleCli(["diff", "412"], read)).stdout);
  assert.ok(d.files.length >= 4 && d.add > 0, "412 changes files");
  const rules = readyRules((await sampleCli(["ready", "409"], read)).stdout);
  assert.equal(rules.length, 6);
  assert.ok(rules.every((r) => r.result === "pass"));
  for (const id of [412, 421, 425, 409]) assert.ok(JSON.parse((await sampleCli(["digest", String(id), "--json"], read)).stdout).text.includes("## Current state"));
  assert.equal((await sampleCli(["merge", "412"], read)).stderr, NOT_SAMPLE);
});
