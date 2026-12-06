// The factory side of the chat: a ticket's sessions (`factory sessions <id> --json`) and the
// retained ChatView that shows them. The V2 Ticket page's Chat view and factory-chat's own
// main.js both draw it. sync.sh copies this folder into factory-ticket/chat/, so ../lib/ is
// the copy of lib/ in whichever mod runs it.
import { div } from "gpui-kit";
import { exec, theme, checking, readTextFile } from "herdr";
import { root } from "../lib/store.js";
import { cliCommand } from "../lib/actions.js";
import CLI from "../lib/cli.js"; // written by scripts/sync.sh
import { chatSessions } from "../lib/ticketchat.js";
import { sampleCli } from "../lib/samplecli.js";
import { v2UI } from "../lib/model.js";
import { ChatView } from "./chat.js";

export class TicketChat {
  constructor() {
    this.entity = null;
    this.slot = { flow: null, head: null, bar: null }; // the page's cards (your move, the daemon's rows) and the bar above the composer, built per draw
    this.rows = null; // the ticket's sessions rows, or null before the CLI answers
    this.key = null;
    this.sent = null;
    this.first = null; // a session id to open on instead of the live one (a smoke run's prop)
  }

  // Again when the ticket's live session may have changed: another ticket, terminal, stage or session count.
  load(ticket, daemon, cx, sample = false) {
    const key = `${ticket.id}:${ticket.terminal ?? ""}:${ticket.stage ?? ""}:${ticket.session ?? ""}:${ticket.state}`;
    if (key === this.key) return;
    if (this.key?.split(":")[0] !== String(ticket.id)) this.rows = null;
    this.key = key;
    if ((!daemon && !sample) || checking()) { this.rows = []; return; }
    cx.spawn(async (cx) => {
      const args = ["sessions", String(ticket.id), "--json"];
      // Sample data: the rows come from the ticket's sample folder (lib/samplecli.js), not the CLI.
      const c = sample ? null : cliCommand(CLI, root(), args);
      const r = sample ? await sampleCli(args, (rel) => readTextFile(`${root()}/${rel}`).catch(() => null), root())
        : await exec(c.command, c.args, { timeout: 30000 }).catch(() => ({ code: 1, stdout: "" }));
      if (this.key !== key) return;
      let rows = [];
      try { rows = r.code === 0 ? JSON.parse(r.stdout.trim().split("\n").at(-1)) : []; } catch { rows = []; }
      this.rows = Array.isArray(rows) ? rows : [];
      cx.notify();
    });
  }

  // Fill the composer with `text` (a page's button): the view takes it the next time its props change.
  prefill(text) { this.pre = { text, n: (this.pre?.n ?? 0) + 1 }; }

  // `active`: the chat shows now (it follows its terminal only then). `panel`: the page's Changes
  // panel ({ open, folded }), for the toggle in the chat's head; none on factory-chat's own page.
  render(ticket, s, cx, active = true, panel = null, slot = null) {
    const daemon = s.source === "daemon";
    this.load(ticket, daemon, cx, s.source === "fixture");
    const props = {
      ticket: { id: ticket.id, title: ticket.title ?? "", terminal: ticket.terminal ?? null, state: ticket.state },
      who: ticket.agent ?? ticket.stage ?? "agent",
      sessions: chatSessions(this.rows ?? [], ticket),
      daemon, active, first: this.first,
      ...(v2UI(s) && ticket.id != null ? { files: true } : {}), // file names open the file popup
      ...(panel ? { panel } : {}),
      ...(slot ? { slotKey: slot.key } : {}), // what the page lays into the conversation changed: redraw
      ...(this.pre ? { prefill: this.pre } : {}),
    };
    this.slot.flow = slot?.flow ?? null;
    this.slot.head = slot?.head ?? null;
    this.slot.bar = slot?.bar ?? null;
    props.slot = this.slot;
    const text = JSON.stringify({ ...props, slot: undefined });
    // A retained view is made and given props outside render: in a task, after a tick (a task's
    // body runs at once up to its first await, which is still inside render).
    const later = (cx) => new Promise((done) => cx.timer.after(0, done));
    if (!this.entity) {
      if (!this.making) { this.making = true; this.sent = text; cx.spawn(async (cx) => { await later(cx); this.entity = cx.new(ChatView, props); cx.notify(); }); }
      return div().id("chat-loading").size_full().bg(theme().background);
    }
    if (text !== this.sent) { this.sent = text; const e = this.entity; cx.spawn(async (cx) => { await later(cx); e.set_props(props); cx.notify(); }); }
    return this.entity;
  }
}
