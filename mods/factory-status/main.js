import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { theme, agents, exec, checking } from "herdr";
import { status } from "./lib/store.js";
import { planPct, planAge, daemonSegment } from "./lib/model.js";
import CLI from "./lib/cli.js"; // written by scripts/sync.sh

// The status bar: daemon, agents, cloud, watched PRs, plan windows, failing rules.
export default class FactoryStatus extends View {
  // The daemon's state is the one the Config page's Daemon bar reads: `factory service status --json`.
  // Herdr's own status bar has no slot a mod can add to, so the daemon segment starts this strip.
  init(_props, cx) {
    this.daemon = undefined; // undefined: not asked yet; null: the CLI didn't answer
    if (checking()) return;
    const ask = (cx) =>
      cx.spawn(async (cx) => {
        const r = await exec(CLI[0], [...CLI.slice(1), "service", "status", "--json"], { timeout: 20000 }).catch(() => null);
        try {
          this.daemon = r?.code === 0 ? JSON.parse(r.stdout) : null;
        } catch {
          this.daemon = null;
        }
        cx.notify();
      });
    ask(cx);
    cx.timer.every(30000, ask);
  }

  render() {
    const t = theme();
    const s = status();
    const bar = h_flex().size_full().px(14).gap(8).items_center().bg(t.chrome).border_t(1).border_color(t.border).text_size(11.8).text_color(t.muted);
    if (!s) return bar.child("no factory status");
    const running = s.tickets.filter((x) => x.state === "running");
    const parts = [
      `${agents().length} ${agents().length === 1 ? "agent" : "agents"}`,
      `${running.filter((x) => x.where === "cloud").length} in cloud`,
      `${s.tickets.filter((x) => x.pr?.watched).length} PR watched`,
      `5h window ${planPct(s.plan, "window_5h")}`,
      `week ${planPct(s.plan, "week")}${planAge(s.plan) ? ` (${planAge(s.plan)})` : ""}`,
      `${s.rules_failing} rules failing`,
      ...(s.plan.hold ? [`nothing new starts: ${s.plan.hold}`] : []),
    ];
    const d = daemonSegment(this.daemon, s.plan);
    return bar
      .child(h_flex().id("daemon").gap(6).items_center().flex_none().text_color(d.on ? t.foreground : t.dim)
        .child(div().size(6).rounded_full().bg(d.on ? t.done : t.dim)).child(d.text))
      .child(div().size(6).rounded_full().bg(s.rules_failing ? t.blocked : t.done))
      .child(parts.join(" · "));
  }
}
