// A stand-in for Herdr's gpui-kit, gpui-base and herdr modules, so a mod's render() runs
// under node. Every builder call is recorded on a plain tree ({ kind, calls, kids }), and
// layoutWidths() lays that tree out along x with the flexbox rules that decide whether a
// row fits: basis, grow, shrink, and the automatic minimum width (min-content unless min_w_0).

import * as me from "./fake-gpui.mjs";

// What each real module exports (~/.config/herdr-app/gpui-kit.d.ts, herdr.d.ts). A test's resolve hook sends
// "gpui-kit", "gpui-base" and "herdr" to fakeFor(spec), so a mod that imports a name the real one lacks fails to load.
const REAL = {
  "gpui-kit": "div svg image list uniform_list PathBuilder Background View",
  "gpui-base": "h_flex v_flex Button Link Checkbox Switch TextView Tabs Tab Progress ProgressTrack ProgressIndicator Avatar AvatarImage AvatarFallback Pagination Accordion AccordionItem AccordionHeader AccordionPanel AccordionTrigger CalendarState pagination_items Radio Toggle RadioGroup ToggleGroup Table TableHeader TableBody TableRow TableHead TableCell TableCaption h_resizable v_resizable resizable_panel Collapsible Popover HoverCard Popup Select Combobox DatePicker Scrollbar v_virtual_list h_virtual_list ScrollHandle VirtualListScrollHandle InputState Input NumberInput TextareaState Textarea EditorState Editor SliderState Slider SliderTrack SliderIndicator SliderThumb OtpState OtpInput DockArea dock_area dock_content set_theme",
  herdr: "exec hc home appHome checking readTextFile writeTextFile knownAgents pickFolder pickFiles playSound run machines spaces agents panes setAgentOrder terminals focused layout layouts commands window setWindowTitle setBadge placement theme themes fonts updates presentUpdateNotes telemetry feedbackPreview feedbackPasteImage feedbackPickImages feedbackAttachImages feedbackClearImages sendFeedback settings keys openOverlay closeOverlay notify props shared setShared nextCommand watchFolder",
};
// Only the names the real module has and this file fakes; the rest are not there to import.
export const fakeFor = (spec) => REAL[spec] && `data:text/javascript,${encodeURIComponent(`export { ${REAL[spec].split(" ").filter((n) => n in me).join(", ")} } from ${JSON.stringify(import.meta.url)};`)}`;

// `shared`: the per-viewer keys a test sets (shared.json); `layout`: the live layout tree.
export const fake = { status: null, reviews: null, shared: {}, layout: null };

const COLOR_SETTERS = new Set(["text_color", "bg", "border_color"]);

function element(kind) {
  const node = { kind, calls: {}, kids: [] };
  const proxy = new Proxy(node, {
    get(target, prop) {
      if (prop === "node") return node;
      if (prop === "then" || typeof prop === "symbol") return undefined;
      // Herdr refuses child(null): "child(value) expects an element, a string, or an entity". Use .when() instead.
      if (prop === "child") return (c) => { if (c == null || c === false) throw new Error(`child(${c}): expects an element, a string, or an entity`); node.kids.push(c); return proxy; };
      if (prop === "children") return (cs) => { for (const c of cs ?? []) if (c != null) node.kids.push(c); return proxy; };
      if (prop === "when") return (cond, f) => (cond ? f(proxy) : proxy);
      if (prop === "hover") return () => proxy;
      // The app's colour setters take a string, never nil: a theme token that does not exist throws here too.
      if (COLOR_SETTERS.has(prop)) return (...args) => { if (typeof args[0] !== "string") throw new Error(`${prop}: expected a string, got ${args[0]}`); node.calls[prop] = args; return proxy; };
      return (...args) => { node.calls[prop] = args; return proxy; };
    },
  });
  return proxy;
}

export const div = () => element("div");
// An anchored surface (gpui-base): its trigger is a child; what a test checks is the `content` slot it was given.
export const Popup = { new: (_id, trigger) => element("div").child(trigger) };
export const h_resizable = () => element("h");
export const resizable_panel = () => element("div");
export const h_flex = () => element("h");
export const v_flex = () => element("v");
export const svg = () => element("div");
export const image = () => element("div");
export class View {}
export const InputState = { new: () => ({ on() {}, value: () => "", set_value() {}, focus() {} }) };
export const Input = { new: () => element("div") };
// factory-chat's composer and side chat: a box whose value a test can set.
export const TextareaState = { new: () => { let v = ""; return { on() {}, value: () => v, set_value(x) { v = x; }, set_auto_grow() {}, focus() {} }; } };
export const Textarea = { new: () => element("div") };
export const TextView = { markdown: (id, text) => element("div").child(text) };
export const EditorState = { new: () => { let v = ""; return { value: () => v, set_value(x) { v = x; }, on() {}, focus() {} }; } };
export const Editor = { new: () => element("div") };
export const v_virtual_list = (id, n, h, key, build) => element("div").children(build({ start: 0, end: Math.min(n, 12) }));
export const Scrollbar = { vertical: () => element("div") };
export const ScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) };

// herdr: lib/store.js reads the status from shared("factory.state"); that is fake.status.
export const settings = () => ({ dark: true });
// Only the colours the real theme() names (herdr.d.ts); anything else is nil, as in the app, so a
// mod that reads a token the theme lacks fails here and not in the window.
const THEME_KEYS = new Set(["background", "surface", "canvas", "chrome", "popover", "raised", "hover", "selected", "border", "input", "foreground", "muted", "dim", "accent", "accent_foreground", "solid", "solid_foreground", "selection", "working", "blocked", "done", "idle", "unknown", ...Array.from({ length: 16 }, (_, i) => `ansi${i}`)]);
export const theme = () => new Proxy({}, { get: (_t, k) => (THEME_KEYS.has(k) ? `color:${String(k)}` : undefined) });
export const checking = () => false;
export const updates = () => fake.updates ?? null;
export const shared = (key) => (key === "factory.state" ? { at: 0, status: fake.status, root: fake.root ?? null, errors: [] } : fake.shared[key] ?? null);
export const setShared = (key, value) => { fake.shared[key] = value; };
export const layout = () => fake.layout;
export const run = () => {};
export const exec = () => {};
// `hc`: every call a test makes is kept in fake.hc when the test sets it to an array.
export const hc = async (args) => (fake.hc?.push(args), { code: 1, stdout: "", stderr: "" });
export const notify = () => {};
export const props = () => ({});
export const readTextFile = async () => null;
export const watchFolder = () => ({ then() {}, cancel() {} });
export const appHome = () => "/fake";
export const home = () => "/fake";
export const spaces = () => [];
export const agents = () => fake.agents ?? [];
export const openOverlay = (o) => { fake.overlays?.push(o); };
// factory-chat reads a terminal's status from terminals(); a test puts the ones it wants in fake.terminals.
export const terminals = () => fake.terminals ?? [];
export const nextCommand = () => new Promise(() => {});
export const window = () => ({ platform: "macos" });

export const cx = { focus_handle: () => ({ is_focused: () => true, focus() {} }), spawn() {}, notify() {}, bind_keys() {}, timer: { every: () => ({ cancel() {} }), after() {} } };

// --- layout ---

const node = (el) => (el && typeof el === "object" ? el.node ?? el : el);
const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{1F000}-\u{1FAFF}\u{20000}-\u{3FFFD}]|\p{Extended_Pictographic}/u;
// Display width in px at 13px text: a narrow glyph ~0.6em, a CJK or emoji one twice that.
export const textWidth = (s) => [...segmenter.segment(String(s).replace(/\x1b\[[0-9;]*m/g, ""))]
  .reduce((n, { segment }) => n + (WIDE.test(segment) ? 2 : 1) * 7.8, 0);

const num = (n, name) => (n.calls[name] ? n.calls[name][0] : null);
const has = (n, name) => name in n.calls;
const padL = (n) => num(n, "pl") ?? num(n, "px") ?? num(n, "p") ?? 0;
const padR = (n) => num(n, "pr") ?? num(n, "px") ?? num(n, "p") ?? 0;
const padX = (n) => padL(n) + padR(n);
const fixedW = (n) => num(n, "w") ?? num(n, "size");
const minW = (n) => (has(n, "min_w_0") ? 0 : num(n, "min_w"));

// The width the content asks for, nothing wrapping (truncate and h_flex never wrap).
function content(el) {
  if (typeof el !== "object") return textWidth(el);
  const n = node(el);
  const f = fixedW(n);
  if (f != null) return f;
  const kids = n.kids.map(content);
  const inner = n.kind === "h" ? kids.reduce((a, b) => a + b, 0) + (num(n, "gap") ?? 0) * Math.max(0, kids.length - 1) : Math.max(0, ...kids);
  return Math.max(inner + padX(n), num(n, "min_w") ?? 0);
}

// The automatic minimum width of a flex item: its min-content, unless min_w_0 / min_w(n) says otherwise.
function autoMin(n) {
  const m = minW(n);
  if (m != null) return m;
  const f = fixedW(n);
  return f != null ? Math.min(f, content(n)) : content(n);
}

// Lays `el` out at `width`, storing x and width on every node (and `used` on a row).
function place(el, x, width) {
  if (typeof el !== "object") return;
  const n = node(el);
  n.x = x;
  n.width = width;
  const inner = width - padX(n);
  const left = x + padL(n);
  const kids = n.kids.filter((k) => typeof k === "object").map(node);
  if (n.kind !== "h") { // block / column: children stretch, but never below their own minimum
    for (const k of kids) place(k, left, fixedW(k) ?? Math.max(inner, num(k, "min_w") ?? 0));
    return;
  }
  const gap = num(n, "gap") ?? 0;
  const items = kids.map((k) => {
    const grow = has(k, "flex_1") ? 1 : 0;
    const basis = fixedW(k) ?? (grow ? 0 : content(k));
    return { k, basis, grow, shrink: has(k, "flex_none") ? 0 : 1, min: autoMin(k), size: basis };
  });
  let free = inner - gap * Math.max(0, items.length - 1) - items.reduce((a, i) => a + i.basis, 0);
  // Resolve flexible lengths: grow or shrink, freeze items at their minimum, repeat.
  for (let round = 0; round < items.length + 1; round++) {
    const open = items.filter((i) => !i.frozen && (free > 0 ? i.grow : i.shrink));
    if (!open.length || Math.abs(free) < 1e-6) break;
    const weight = open.reduce((a, i) => a + (free > 0 ? i.grow : i.shrink * i.basis), 0);
    if (!weight) break;
    for (const i of open) i.size = i.size + free * (free > 0 ? i.grow : i.shrink * i.basis) / weight;
    const clamped = open.filter((i) => i.size < i.min);
    for (const i of clamped) { i.size = i.min; i.frozen = true; }
    free = inner - gap * Math.max(0, items.length - 1) - items.reduce((a, i) => a + i.size, 0);
    if (!clamped.length) break;
  }
  let at = left;
  for (const i of items) { place(i.k, at, Math.max(i.size, i.min)); at += Math.max(i.size, i.min) + gap; }
  n.used = (items.length ? at - gap : left) - x + padR(n); // how wide the children actually are
}

export function layoutWidths(el, width) {
  place(el, 0, width);
  return node(el);
}

export function find(root, pred, path = []) {
  const n = node(root);
  if (typeof n !== "object") return [];
  const here = pred(n) ? [{ n, path }] : [];
  return here.concat(...n.kids.map((k) => find(k, pred, [...path, n])));
}

export const text = (n) => n.kids.filter((k) => typeof k !== "object").join("");
