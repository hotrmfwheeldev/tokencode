/**
 * Swarm: several agents build one project at the same time, each its own files. Only for models that fit on the graphics card
 * whole: there the card works on several texts at once nearly as quickly as on one. They share one context (`--kv-unified`), and
 * llama.cpp reads the start that is the same for all of them only once.
 */
import type { Agent, AgentUI } from "./agent";
import path from "node:path";
import { looseCalls } from "./inference/strictcalls";
import { gist } from "./persistent";
import { ENOUGH } from "./thinking";
import type { Config, ToolContext, TurnResult } from "./types";

/** Least context for one agent: the instructions and tools, which are shared, and room for its own files. */
const EACH = 12 * 1024, MOST = 8;
/** Graphics memory that is left free beside a model, for what each agent needs of its own. */
const SPARE = 1024 ** 3 / 2;
/** How many agents can work at once. `state`: bytes each conversation takes whatever its length, in models that have such a state. Below 2 there is no swarm. */
export const seatsFor = (context: number, whole: boolean, state = 0) => (whole ? Math.min(MOST, Math.floor(context / EACH), 1 + Math.floor(SPARE / Math.max(1, state))) : 0);

/** Why a model that tokencode loaded works alone, for the button. `now` is its context, and `at` how many agents another one would allow. */
export function whyAlone(now: number, top: number, at: (context: number) => number, free: number, card: number): string {
  const k = (n: number) => `${Math.floor(n / 1024)}k`, gb = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GB`, least = 2 * EACH;
  if (!free) return "A swarm needs a graphics card that holds the whole model, and none is free here.";
  if (now < least && at(least) > 1) return `A swarm needs a context of at least ${k(least)}, and this one is ${k(now)}. Choose a larger one.`;
  for (let c = Math.ceil(Math.min(now, top) / 4096) * 4096 - 4096; c >= least; c -= 4096) if (at(c) > 1) return `There is no room for a swarm with a context of ${k(now)}. Choose ${k(c)} or less.`;
  return `This model is too large to swarm on your PC.${card > free ? ` It needs about ${gb(card)} of graphics memory, and ${gb(free)} can be used.` : ""}`;
}

export interface Part { title: string; files: string[]; task: string }
export interface Plan { agreement: string; parts: Part[] }

const schema = (most: number) => ({
  type: "object", required: ["agreement", "parts"], additionalProperties: false,
  properties: {
    agreement: { type: "string", maxLength: 2000 }, // llama.cpp refuses more
    parts: { type: "array", minItems: 1, maxItems: most, items: { type: "object", required: ["title", "files", "task"], additionalProperties: false, properties: { title: { type: "string", maxLength: 60 }, files: { type: "array", items: { type: "string", maxLength: 120 }, minItems: 1, maxItems: 12 }, task: { type: "string", maxLength: 1000 } } } },
  },
});
/** Dory 4B wrote its whole plan while thinking, and then once more. By 500 tokens it knew the parts. */
const THOUGHT = 500;
/** `limit`: tokens of thinking that the user's choice allows, if it has a limit, and 0 for none. */
export const planFormat = (most: number, limit = THOUGHT) => ({ ...(limit ? { thinking_budget_tokens: Math.min(THOUGHT, limit), reasoning_budget_message: ENOUGH } : {}), response_format: { type: "json_schema", json_schema: { name: "plan", schema: schema(most) } } });
export const planText = (goal: string, most: number) => `${goal}

(Before the work begins, split it up for at most ${most} agents who work at the same time and cannot talk to each other. They do not see this conversation, only the request above and your answer, so write down everything they need to know from it. Use as many as there are independent parts. Every file belongs to one part only, so prefer several files over one large file. Answer with JSON:
"agreement": what all parts must keep to so that they fit together: which files there are, how they load each other, the exact names and arguments of shared functions, the shape of shared data, the style. Be exact.
"parts": for each agent a short "title", the "files" it writes, and its "task" in a few sentences.
Do not give one agent files that another could write. Only if a single file has to be written or changed, or nothing at all, give a single part.)`;

/** null: there is nothing to split. Every file ends up in one part only. */
export function readPlan(text: string, most: number): Plan | null {
  let raw: any;
  try { raw = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)); } catch { return null; }
  const taken = new Set<string>(), parts: Part[] = [];
  for (const p of Array.isArray(raw?.parts) ? raw.parts.slice(0, most) : []) {
    const files = (Array.isArray(p?.files) ? p.files : []).filter((f: unknown): f is string => typeof f === "string").map(tidy).filter((f: string) => f && !MADE.test(f) && !taken.has(key(f)) && !!taken.add(key(f)));
    if (files.length && typeof p.task === "string") parts.push({ title: String(p.title ?? "").trim().slice(0, 60) || files[0]!, files, task: p.task.trim() });
  }
  const one = parts[0];
  if (parts.length === 1 && one!.files.length > 1) { // small models like to put everything into one part
    const n = Math.min(most, one!.files.length), all = one!.files;
    parts.splice(0, 1, ...Array.from({ length: n }, (_, k) => { const files = all.filter((_, i) => i % n === k); return { title: files.join(", ").slice(0, 60), files, task: `of the following, do what belongs into ${files.join(", ")}. ${one!.task}` }; }));
  }
  return parts.length > 1 ? { agreement: String(raw.agreement ?? "").trim(), parts } : null;
}
/** Files that a program makes. Dory planned a "physics.js.map" next to every script. */
const MADE = /\.(map|lock|log)$|(^|\/)(node_modules|\.git)\//i;
const tidy = (f: string) => f.trim().replaceAll("\\", "/").replace(/^(\.?\/)+/, "");
const key = (f: string) => tidy(f).toLowerCase(); // Windows does not tell Car.js from car.js

/** The beginning is the same for all agents, so it is read once. */
export function partText(goal: string, plan: Plan, i: number): string {
  const p = plan.parts[i]!;
  return `${plan.parts.length} agents build this together, at the same time, and cannot talk to each other. The request, in the user's words:
"""${goal}"""

What all of them keep to:
${plan.agreement || "Nothing was agreed on."}

The parts:
${plan.parts.map((q, k) => `${k + 1}. ${q.title}: ${q.files.join(", ")}`).join("\n")}

You do part ${i + 1}, "${p.title}", and nothing else: ${p.task}
Write only ${p.files.join(", ")}. The other files are being written right now, so they may be missing or unfinished. Do not wait for them and do not create them: trust what was agreed on. Where your files need the others, put in the lines that load and start them now (script tags, links, imports, calls), as nobody does that for you. Nobody answers questions. Test your part alone if that is possible. End with at most three sentences: what your files offer, and what is still open.`;
}

/** A file that an agent writes or checks for another one. */
type Loans = Map<string, number>;
/** Who may write which file. One that nobody was given belongs to whoever writes it first, and so does one that is lent. */
export function owners(plan: Plan, lent: Loans = new Map()): (i: number) => (file: string) => string | null {
  const of = new Map(plan.parts.flatMap((p, i) => p.files.map((f) => [key(f), i] as const)));
  return (i) => (file) => {
    const k = key(file), who = of.get(k) ?? i, to = lent.get(k);
    if (who === i || to === i) { of.set(k, i); if (to !== i) lent.delete(k); return null; }
    const mine = plan.parts[i]!.files;
    if (mine.some((f) => key(f) === k)) return `not written: another agent was done early and has taken over ${file} from you. Leave it out and go on.`;
    return `not written: ${file} belongs to another agent (part ${who + 1}, "${plan.parts[who]!.title}"), who is writing it now. Keep to your own files: ${mine.join(", ")}`;
  };
}

/** Files that cannot even be read by what runs them, with the line. */
export function broken(files: string[], read: (file: string) => string): string[] {
  const kinds: Record<string, "jsx" | "ts" | "tsx"> = { js: "jsx", mjs: "jsx", cjs: "jsx", jsx: "jsx", ts: "ts", mts: "ts", cts: "ts", tsx: "tsx" };
  return files.flatMap((f) => {
    const end = path.posix.extname(f).slice(1).toLowerCase(), text = read(f);
    if (!text.trim()) return [];
    try {
      if (end === "json") { if (!/(^|[/.])(ts|js)config\b|^\.vscode\//i.test(tidy(f))) JSON.parse(text.replace(/^\uFEFF/, "")); }
      else if (kinds[end]) new Bun.Transpiler({ loader: kinds[end] }).transformSync(text);
      return [];
    } catch (e: any) {
      const why = String(e?.message ?? e).split("\n")[0]!;
      return /top-level return/i.test(why) ? [] : [`${f} has a syntax error${e?.position?.line ? ` in line ${e.position.line}` : ""}: ${why}.`]; // node allows that one
    }
  });
}

/** A line of a file that only a module may have. */
const MODULE = /^\s*(?:export\s+(?:default\b|const\b|let\b|var\b|class\b|async\b|function\b|[{*])|import(?:\s+[\w$]|\s*[{*"']))/m;
/** What does not fit together: pages that load what is not there, and imports of names that do not exist. Small models forget to load what another agent wrote. Only `mine` are looked at, in a project of `files`. */
export function looseEnds(mine: string[], files: string[], read: (file: string) => string, exists: (file: string) => boolean): string[] {
  const own = new Set(mine.map(key)), of = (end: RegExp) => files.filter((f) => end.test(f)), ours = (f: string) => own.has(key(f)), pages = of(/\.html?$/i);
  const text = new Map(of(/\.(?:html?|[cm]?[jt]sx?|css|json|svelte|vue)$/i).map((f) => [f, read(f)])), ends: string[] = [];
  for (const page of pages.filter(ours)) for (const [tag, ref] of (text.get(page) ?? "").replace(/<!--[\s\S]*?-->/g, "").matchAll(/<(?:script|link|img|audio|source|video)\b[^>]*?\s(?:src|href)\s*=\s*["']?([^"'\s>]+)[^>]*/gi)) {
    let at = ref!.replace(/[?#].*$/, "");
    try { at = decodeURI(at); } catch { /* as it is */ }
    if (!at || /^(?:[a-z][\w+.-]*:|\/)/i.test(at) || /[{$]/.test(at)) continue; // from the web, or filled in later
    const file = path.posix.join(path.posix.dirname(tidy(page)), at);
    if (!exists(file)) ends.push(`${page} loads ${ref}, which does not exist.`);
    else if (/^<script\b/i.test(tag) && !/\stype\s*=\s*["']?module\b/i.test(tag) && MODULE.test([...text].find(([f]) => key(f) === key(file))?.[1] ?? "")) ends.push(`${page} loads ${ref} as a plain script, but ${ref} uses import or export, so the browser refuses it. It needs <script type="module">.`);
  }
  for (const f of pages.length ? of(/\.(?:js|mjs|css)$/i).filter(ours) : []) {
    const name = path.posix.basename(tidy(f)), stem = name.replace(/\.\w+$/, "");
    if (/(?:^|[.\-_])(?:test|spec|config|setup|sw|worker|server|build)(?:[.\-_]|$)|^(?:test|script|tool|bin|server|dist|build)s?\//i.test(tidy(f))) continue; // started in other ways
    const said = [...text].some(([g, t]) => g !== f && (t.includes(name) || new RegExp(`(?:\\bfrom|\\bimport|\\brequire)\\s*\\(?\\s*["'](?:[^"'\\n]*/)?${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`).test(t)));
    if (!said) ends.push(`Nothing loads ${f}, so it has no effect.`);
    else { // it is loaded, but it may only offer things that nobody uses
      const code = text.get(f) ?? "", offers = [...code.matchAll(/^export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|var|class)\s+([\w$]+)/gm)].map((m) => m[1]!);
      const acts = code.split("\n").some((l) => /^[\w$([`]/.test(l) && !/^(?:export|import|async|function|class|const|let|var)\b/.test(l));
      const used = (n: string) => { const word = new RegExp(`(?<![\\w$])${n.replaceAll("$", "\\$")}(?![\\w$])`, "g"); return [...text].some(([g, t]) => g === f ? (t.replace(/"[^"\n]*"|'[^'\n]*'/g, "").match(word)?.length ?? 0) > 1 : /\.(?:html?|[cm]?[jt]sx?|svelte|vue)$/i.test(g) && word.test(t.replace(/\b(?:id|class|name)\s*=\s*["']?[^"'>]*/gi, "").replace(/<title>.*?<\/title>/gi, "").replaceAll(name, ""))); };
      if (offers.length && !acts && !offers.some(used)) ends.push(`Nothing calls what ${f} exports (${offers.slice(0, 4).join(", ")}), so it has no effect.`);
    }
  }
  const by = new Map([...files].reverse().map((f) => [key(f), f])), stems = [...own].map((f) => path.posix.basename(f).replace(/\.\w+$/, "")), near = new RegExp(stems.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") || "$^", "i");
  for (const [f, t] of text) if (/\.(?:html?|[cm]?[jt]sx?|svelte|vue)$/i.test(f) && (ours(f) || near.test(t) || stems.includes("index"))) for (const [, one, some, ref] of plain(t).replace(/`(?:\\.|[^`\\])*`/g, "``").matchAll(/(?<=^|[;>}]|\n)\s*import\s+(?!type\b)(?:([\w$]+)\s*,?\s*)?(?:\{([^}]*)\}|\*\s*as\s+[\w$]+)?\s*from\s*["'](\.[^"'\n]+)["']/g)) {
    const at = path.posix.join(path.posix.dirname(tidy(f)), ref!), bare = at.replace(/\.[cm]?jsx?$/i, ""), file = [...["", ".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".tsx", ".jsx", ".d.ts", ".json", ".vue", ".svelte", "/index.js", "/index.mjs", "/index.ts", "/index.tsx", "/index.jsx"].map((e) => at + e), ...(bare === at ? [] : [".ts", ".tsx", ".mts", ".cts"].map((e) => bare + e))].map((g) => by.get(key(g))).find(Boolean);
    if (!file && ours(f) && /^(?:|\.[cm]?[jt]sx?)$/i.test(path.posix.extname(ref!)) && !at.startsWith("..") && !exists(at)) { ends.push(`${f} imports ${ref}, which does not exist.`); continue; }
    const has = file && (ours(f) || ours(file)) && /\.[cm]?[jt]sx?$/i.test(file) ? exportsOf(text.get(file) ?? "") : null;
    if (!has) continue;
    const gone = [...(one ? ["default"] : []), ...(some ?? "").split(",").map((n) => n.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!).filter(Boolean)].filter((n) => !has.includes(n));
    const real = has.filter((n) => n !== "default");
    if (gone.length) ends.push(`${f} imports ${gone.map((n) => (n === "default" ? `a default (${one})` : n)).join(", ")} from ${ref}, which ${has.length ? `only exports ${has.map((n) => (n === "default" ? "a default" : n)).join(", ")}` : "exports nothing"}, so ${pages.length ? "the browser stops there" : "it fails as soon as it is loaded"}.${gone[0] === "default" && real.length ? ` Write import { ${real.includes(one!) ? one : real[0]} } from "${ref}".` : ""}`);
  }
  return [...new Set(ends)];
}
/** Without comments. Strings stay, as a pattern such as "src/**" is no comment. */
const plain = (code: string) => code.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->/g, (_, text) => text ?? "").replace(/^\s*\/\/.*$/gm, "");
/** The names a file exports, or null when that cannot be told from its text. */
function exportsOf(code: string): string[] | null {
  const t = code, names: string[] = []; // with comments: a name too many is no false alarm
  if (/^\s*export\s*\*|\bmodule\.exports\b|^\s*exports\.|^\s*export\s+(?:const|let|var)\s*[[{]|^\s*export\s+(?:const|let|var)\b[^\n;]*,\s*$|^\s*export\s+(?:const|let|var)\b[^\n;]*,\s*[\w$]+\s*=/m.test(t)) return null;
  if (/^\s*export\s+default\b/m.test(t)) names.push("default");
  for (const [, n] of t.matchAll(/^\s*export\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\s*\*?|class|const|let|var|enum|type|interface|namespace)\s*([\w$]+)/gm)) names.push(n!);
  for (const [, list] of t.matchAll(/^\s*export\s*(?:type\s*)?\{([^}]*)\}/gm)) for (const n of list!.split(",")) { const as = n.trim().replace(/^type\s+/, "").split(/\s+as\s+/).pop()!; if (as) names.push(as); }
  return names;
}
export const tieText = (ends: string[]) => `This does not fit together yet:\n${ends.map((e) => `- ${e}`).join("\n")}\nFix it, or say in one sentence why it is meant to be like that.`;

export const finishText = (goal: string, plan: Plan, reports: string[], ends: string[] = []) => `${goal}

(${plan.parts.length} agents have worked on this at the same time, and their files are in the project now. What they had agreed on:
${plan.agreement}

Their reports:
${plan.parts.map((p, i) => `${i + 1}. ${p.title} (${p.files.join(", ")}): ${reports[i]}`).join("\n")}
${ends.length ? `\nFound already:\n${ends.map((e) => `- ${e}`).join("\n")}\n` : ""}
Now put it together. Read the files, check that they really fit each other, above all names, arguments and the order in which they load. Add what is missing, test the whole and fix what does not work. Then say in a few sentences what was built.)`;

/** For an agent that is done while others still work. `busy`: the agent of that part is still at it. */
export function helpText(plan: Plan, k: number, files: string[], busy: boolean): string {
  const p = plan.parts[k]!, rest = p.files.filter((f) => !files.includes(f)), many = files.length > 1;
  return `Your part is done, but the whole is not. Help with part ${k + 1}, "${p.title}", ${busy ? "whose agent is still working" : "which was left unfinished"}. Its task: ${p.task}
Write ${files.join(", ")} for it now, with the edit_file tool.${rest.length ? ` ${rest.join(", ")} ${busy ? `${rest.length > 1 ? "are" : "is"} its own agent's work, so leave ${rest.length > 1 ? "them" : "it"} alone` : `${rest.length > 1 ? "belong" : "belongs"} to it too`}.` : ""} What all keep to still holds. Read files that are there already if ${many ? "these" : "this one"} must fit them. End with one or two sentences: what ${many ? "these files offer" : "this file offers"}.`;
}
export function checkText(plan: Plan, k: number, faults: string[]): string {
  const p = plan.parts[k]!;
  return `Your part is done, but the whole is not. Help by checking part ${k + 1}, "${p.title}" (${p.files.join(", ")}), whose agent has finished. Its task: ${p.task}
${faults.length ? `Found already:\n${faults.map((e) => `- ${e}`).join("\n")}\n` : ""}Read its files. Look only for what is really wrong: errors, names or arguments that differ from what all keep to or from your own files, something in its task that is missing. Run what can be tested quickly. Fix what is wrong with small edits (old_string and new_string). Do not rewrite, rename or restyle anything, and change nothing if it is right. End with one or two sentences: what you fixed, or that nothing was wrong.`;
}

export type State = "working" | "done" | "failed";
export interface Team {
  cfg: Config;
  goal: string;
  plan: Plan;
  signal: AbortSignal;
  /** an agent with a fresh conversation, which talks to `ui` */
  hire(cfg: Config, ui: AgentUI): { agent: Pick<Agent, "runTurn" | "cancel">; ctx: Parameters<Agent["runTurn"]>[1] };
  approve(command: string, reason: string, signal: AbortSignal): Promise<boolean>;
  exists(file: string): boolean;
  /** saves a file for an agent that only showed it in its reply, or puts an earlier text back */
  save?(file: string, text: string): void;
  /** "": not there. Without it, nobody checks the work of others. */
  read?(file: string): string;
  /** starts the engine again if it ended */
  revive?(signal: AbortSignal): Promise<void>;
  /** how long a check may go on once everything is written, in ms */
  grace?: number;
  onState(i: number, state: State, text: string): void;
  /** tokens per second of all agents together, over the last seconds */
  onSpeed?(perSecond: number): void;
}

const NOTHING = (files: string[], all: boolean) => `${all ? "None of your files exist yet, so nothing of your part is done." : `${files.join(", ")} ${files.length > 1 ? "do" : "does"} not exist yet, so your part is not done.`} Write ${files.join(", ")} now, with the edit_file tool. Text in your answer is not saved anywhere.`;

/** Small models sometimes show a file in their reply instead of writing it, or write the call as text. Only what clearly is one of `files`. */
export function shown(reply: string, files: string[]): [string, string][] {
  const calls = looseCalls(reply).flatMap(({ args: a }): [string, string][] => {
    const text = typeof a.content === "string" && a.content ? a.content : !a.old_string && typeof a.new_string === "string" ? a.new_string : "", at = key(String(a.path ?? a.file_path ?? a.file ?? ""));
    const same = files.filter((f) => key(f) === at), near = files.filter((f) => path.posix.basename(key(f)) === path.posix.basename(at)), f = same[0] ?? (near.length === 1 && !at.startsWith("..") ? near[0] : undefined); // src/clock.js for clock.js
    return f && text.trim() && !a.append ? [[f, text]] : [];
  });
  if (calls.length) return [...new Map(calls)];
  const out: [string, string][] = [], left = new Set(files), kind = (f: string) => path.posix.extname(f).slice(1).toLowerCase(), same: Record<string, string> = { javascript: "js", typescript: "ts", python: "py", markdown: "md", mjs: "js", jsx: "js", tsx: "ts" };
  const blocks = [...reply.matchAll(/(^|\n)([^\n]*)\n*\n?```([\w+-]*)[^\n]*\n([\s\S]*?)\n```/g)].map((m) => ({ before: m[2]!, lang: same[m[3]!.toLowerCase()] ?? m[3]!.toLowerCase(), code: m[4]! })).filter((b) => b.code.split("\n").length >= 5 && !/\.\.\. ?(rest|existing|remaining|your)|(rest|remaining) of (the|your) code/i.test(b.code));
  const fits = (f: string, lang: string) => !lang || lang === (same[kind(f)] ?? kind(f));
  for (const b of blocks) {
    const near = `${b.before}\n${b.code.split("\n").slice(0, 2).join("\n")}`, named = [...left].filter((f) => near.includes(path.posix.basename(f)) && fits(f, b.lang)), could = [...left].filter((f) => fits(f, b.lang));
    // A block that says it is another file is not the one that happens to be missing.
    const top = b.code.split("\n")[0]!, says = [...`${b.before}\n${/^\s*(?:\/[/*]|#|<!--)/.test(top) ? top : ""}`.matchAll(/[\w-]+\.(?:[cm]?[jt]sx?|css|html?|json|py|md)\b/gi)].map((m) => m[0].toLowerCase());
    if (says.length && !named.length && !could.some((f) => says.includes(path.posix.basename(f).toLowerCase()))) continue;
    const f = named.length === 1 ? named[0]! : !named.length && could.length === 1 && blocks.filter((c) => fits(could[0]!, c.lang)).length === 1 ? could[0]! : null;
    if (f) { left.delete(f); out.push([f, `${b.code}\n`]); }
  }
  return out;
}

const names = (files: string[]) => files.length > 3 ? `${files.slice(0, 2).join(", ")} and ${files.length - 2} more` : files.join(", ");

/**
 * All parts at once. Whoever is done helps: first with files that nobody has begun, half of what the busiest agent has left or all of
 * what one that ended left behind, then by checking a part that is finished. Returns what each agent reported, and how much was written.
 */
export async function work(t: Team): Promise<{ reports: string[]; failed: number; tokens: number; seconds: number; /** files written for others */ lent: number; /** parts checked by another agent */ checked: number }> {
  const { parts } = t.plan, n = parts.length, each = Math.floor(t.cfg.maxContextTokens / n), lent: Loans = new Map(), may = owners(t.plan, lent), start = Date.now();
  // Together they never need more than the context there is
  const cfg: Config = { ...t.cfg, maxContextTokens: each, maxTokens: Math.min(t.cfg.maxTokens, Math.max(2048, Math.floor(each * 0.3))), verify: "" };
  let tokens = 0, forOthers = 0, checks = 0, writing = n, late: ReturnType<typeof setTimeout> | undefined;
  const times: number[] = []; // when a token was written
  const wrote = () => times.push(performance.now());
  const speed = setInterval(() => {
    const now = performance.now();
    while (times.length && times[0]! < now - 3000) times.shift();
    if (times.length > 20) t.onSpeed?.((times.length * 1000) / Math.max(1000, now - times[0]!));
  }, 500);

  /** What is known of each part. `end`: how its own agent ended, `aid`: what others did for it. */
  const at = parts.map(() => ({ over: false, end: null as TurnResult | null, trouble: "", on: "", news: [] as string[], aid: [] as string[], /** somebody checks it or did */ seen: false, helps: false, did: [] as string[] }));
  const tries = new Map<string, number>(), checking = new Set<() => void>(), gone = (k: number) => parts[k]!.files.filter((f) => !t.exists(f));
  const lost = (k: number) => !at[k]!.end || !!at[k]!.end!.error || at[k]!.end!.cancelled;
  /** An agent without work waits for this. */
  let bell = () => {}, rung = new Promise<void>((r) => (bell = r));
  const ring = () => { bell(); rung = new Promise((r) => (bell = r)); };
  const pen = (by: 1 | -1) => {
    writing += by;
    clearTimeout(late);
    if (!writing) late = setTimeout(() => checking.forEach((stop) => stop()), t.grace ?? 30_000);
    ring();
  };
  const next = (i: number): { k: number; files: string[] | null } | null => {
    let best: { k: number; files: string[] } | null = null;
    for (let k = 0; k < n; k++) {
      if (k === i) continue;
      const left = gone(k).filter((f) => !lent.has(key(f))), open = at[k]!.over ? left : left.slice(Math.ceil(left.length / 2));
      const files = open.filter((f) => (tries.get(key(f)) ?? 0) < 2 && !at[k]!.on.includes(f));
      if (files.length && (!best || (at[k]!.over && !at[best.k]!.over) || (at[k]!.over === at[best.k]!.over && files.length > best.files.length))) best = { k, files };
    }
    if (best || !writing || !t.read) return best;
    const done = parts.flatMap((p, k) => (k !== i && at[k]!.over && !at[k]!.seen && gone(k).length < p.files.length ? [k] : []));
    return done.length ? { k: done.find(lost) ?? done[0]!, files: null } : null;
  };

  await Promise.all(parts.map(async ({ title, files }, i) => {
    const me = at[i]!;
    let helping = "", cut = false;
    const ui: AgentUI = {
      streamDelta() {}, reasoningDelta() {}, queueNote() {}, flushNotes() {}, batchStart() {}, batchEnd() {}, toolStart() {}, toolEnd() {}, note() {}, warn() {}, wrote,
      streamEnd: (s) => { tokens += s.tokensOut; },
      error: (text) => { if (!helping) me.trouble = text; },
      now: (text) => { if (text) { me.on = text; t.onState(i, "working", helping + text); } },
    } as AgentUI;
    const mine = (of: string[]) => of.filter((f) => [undefined, i].includes(lent.get(key(f)))), missing = (of: string[]) => mine(of).filter((f) => !t.exists(f)), none = () => missing(files).length > 0 && missing(files).length === mine(files).length, whole = partText(t.goal, t.plan, i);
    let { agent, ctx } = t.hire(cfg, ui), r: TurnResult | null = null;
    const stop = () => { agent.cancel(); ring(); };
    t.signal.addEventListener("abort", stop, { once: true });
    t.onState(i, "working", "Starting");
    const turn = async (text: string, of: string[], must?: string) => {
      if (t.signal.aborted || r?.cancelled) return;
      r = await agent.runTurn(text, ctx, { approve: (c, why) => t.approve(c, why, t.signal), mayWrite: may(i), must, revive: t.revive, news: () => me.news.splice(0).join("\n") || null } as Partial<ToolContext>, undefined, true);
      if (!r.cancelled) for (const [f, code] of shown(r.finalText, missing(of))) if (!may(i)(f)) t.save?.(f, code);
    };
    const told = () => { const end = r as TurnResult | null; return gist(end?.finalText ?? "") || ""; };

    /** false: this agent is of no use any more. */
    const help = async (k: number, load: string[]): Promise<boolean> => {
      const its = at[k]!, one = load.length === 1;
      let back = load;
      r = null;
      for (const f of load) lent.set(key(f), i);
      if (its.over) { if (!its.helps) t.onState(k, "failed", `The agent of ${title} writes ${names(load)}`); }
      else its.news.push(`Another agent was done early and now writes ${load.join(", ")} for you. Leave ${one ? "it" : "them"} out and go on with the rest.`);
      helping = `Helping with ${parts[k]!.title}: `;
      pen(1);
      try {
        await turn(helpText(t.plan, k, load, !its.over), load);
        if (missing(load).length) await turn(NOTHING(missing(load), missing(load).length === load.length), load, "edit_file");
      } catch { r = null; } finally {
        back = missing(load);
        const wrote = load.filter((f) => t.exists(f) && lent.get(key(f)) === i);
        for (const f of load) if (lent.get(key(f)) === i) lent.delete(key(f));
        for (const f of back) tries.set(key(f), (tries.get(key(f)) ?? 0) + 1);
        if (back.length && !its.over) its.news.push(`${back.join(", ")} ${back.length > 1 ? "were" : "was"} not written by the other agent after all, so ${back.length > 1 ? "they are" : "it is"} yours again.`);
        if (wrote.length) { its.aid.push(`The agent of part ${i + 1} wrote ${wrote.join(", ")}: ${told() || "no report"}`); me.did.push(parts[k]!.title); forOthers += wrote.length; }
        if (its.over && !its.helps) t.onState(k, ...result(k, true));
        pen(-1);
      }
      const end = r as TurnResult | null;
      return back.length < load.length && !!end && !end.error && !end.cancelled; // one that gets nothing done does not go on
    };
    const check = async (k: number): Promise<boolean> => {
      const its = at[k]!, there = parts[k]!.files.filter((f) => t.exists(f)), before = new Map(there.map((f) => [f, t.read!(f)])), halt = () => { cut = true; agent.cancel(); };
      its.seen = true; cut = false; r = null;
      for (const f of there) lent.set(key(f), i);
      helping = `Checking ${parts[k]!.title}: `;
      checking.add(halt);
      try { await turn(checkText(t.plan, k, broken(there, t.read!)), []); } catch { r = null; } finally {
        checking.delete(halt);
        for (const f of there) if (lent.get(key(f)) === i) lent.delete(key(f));
      }
      const end = r as TurnResult | null, changed = there.filter((f) => t.read!(f) !== before.get(f));
      // A check must not make things worse: what broke, or lost much of its text, is put back.
      const worse = changed.filter((f) => { const old = before.get(f)!, now = t.read!(f); return now.length < old.length * 0.6 || broken([f], t.read!).length > broken([f], () => old).length; });
      for (const f of worse) t.save?.(f, before.get(f)!);
      const kept = changed.filter((f) => !worse.includes(f)), by = `The agent of part ${i + 1}`;
      if (end && !end.error && !end.cancelled) { its.aid.push(`${by} checked it${kept.length ? ` and changed ${kept.join(", ")}` : ""}: ${worse.length ? "its changes did more harm than good and were undone." : told() || "nothing was wrong."}`); me.did.push(parts[k]!.title); checks++; }
      else if (kept.length) its.aid.push(`${by} was still checking it and had changed ${kept.join(", ")}, so look at ${kept.length > 1 ? "those" : "that"} once more.`);
      return !!end && !end.error && (!end.cancelled || cut);
    };

    try {
      try {
        const own = (text: string, must?: string) => turn(text, files, must).catch((e) => { me.trouble = e?.message ?? String(e); r = null; }), fell = () => !r || !!(r as TurnResult).error;
        await own(whole);
        // Small models sometimes only describe what they would write. Then the next reply has to be a file, and after that someone new tries.
        if (!fell() && missing(files).length) await own(NOTHING(missing(files), none()), "edit_file");
        if ((fell() || missing(files).length) && !t.signal.aborted) {
          t.onState(i, "working", "Trying again");
          const left = missing(files), there = mine(files).filter((f) => !left.includes(f));
          ({ agent, ctx } = t.hire(cfg, ui));
          await own(`${whole}\n\n${there.length ? `Another agent began this part and stopped early. ${there.join(", ")} ${there.length > 1 ? "exist" : "exists"} already${left.length ? "" : ", but may be unfinished: read, then finish what is missing and fix what is wrong"}. ` : ""}${left.length ? `Begin now: write the complete ${left[0]} with the edit_file tool.` : ""}`.trim(), left.length ? "edit_file" : undefined);
        }
      } catch (e: any) { me.trouble = e?.message ?? String(e); r = null; }
      me.end = r as TurnResult | null; me.over = true; me.on = "";
      let fit = !lost(i) && gone(i).length < files.length;
      const row = () => t.onState(i, ...result(i, true));
      row();
      pen(-1);
      while (fit && !t.signal.aborted) {
        const job = next(i);
        if (job) { me.helps = true; fit = job.files ? await help(job.k, job.files) : await check(job.k); me.helps = false; helping = ""; row(); }
        else if (writing) await rung;
        else break;
      }
    } finally { t.signal.removeEventListener("abort", stop); }
  })).finally(() => { clearInterval(speed); clearTimeout(late); });
  /** The row of an agent: how its part stands. `yet`: others may still help. */
  function result(k: number, yet = false): [State, string] {
    const a = at[k]!, left = gone(k), stopped = t.signal.aborted || (a.end?.cancelled && !a.aid.length), bad = left.length === parts[k]!.files.length || (lost(k) && (left.length > 0 || !a.aid.length));
    if (bad) return ["failed", stopped ? "Stopped" : left.length ? `${left.join(", ")} not written yet. ${yet ? "Another agent" : "The last step"} does it.` : `Stopped early: ${a.end?.error || a.trouble}`];
    const did = a.did.length ? ` Then helped with ${[...new Set(a.did)].join(", ")}.` : "";
    return ["done", lost(k) ? "Finished by another agent" : `${gist(a.end!.finalText) || parts[k]!.files.join(", ")}${did}`];
  }
  let failed = 0;
  const reports = parts.map(({ files, task }, k) => {
    const a = at[k]!, left = gone(k), [state, text] = result(k), many = left.length > 1;
    if (state === "failed") failed++;
    t.onState(k, state, text);
    const todo = left.length ? ` ${left.join(", ")} ${many ? "are" : "is"} missing and nobody else writes ${many ? "them" : "it"}, so do that first. The task was: ${task}` : "";
    const own = lost(k) || left.length === files.length ? `did not finish (${a.end?.cancelled ? "stopped" : a.end?.error || a.trouble || "it wrote none of its files"}).${todo || (a.aid.length ? "" : " Its files may be unfinished.")}` : `${a.end!.truncated ? "ran out of steps, so this may be unfinished. " : ""}${a.end!.finalText.trim().slice(-900) || "no report"}${todo}`;
    return [own, ...a.aid].join(" ");
  });
  return { reports, failed, tokens, seconds: (Date.now() - start) / 1000, lent: forOthers, checked: checks };
}
