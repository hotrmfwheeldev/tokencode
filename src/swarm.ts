/**
 * Swarm: several agents build one project at the same time, each its own files. Only for models that fit on the graphics card
 * whole: there the card works on several texts at once nearly as quickly as on one. They share one context (`--kv-unified`), and
 * llama.cpp reads the start that is the same for all of them only once.
 */
import type { Agent, AgentUI } from "./agent";
import path from "node:path";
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

/** Who may write which file. One that nobody was given belongs to whoever writes it first. */
export function owners(plan: Plan): (i: number) => (file: string) => string | null {
  const of = new Map(plan.parts.flatMap((p, i) => p.files.map((f) => [key(f), i] as const)));
  return (i) => (file) => {
    const who = of.get(key(file)) ?? i;
    if (who === i) { of.set(key(file), i); return null; }
    return `not written: ${file} belongs to another agent (part ${who + 1}, "${plan.parts[who]!.title}"), who is writing it now. Keep to your own files: ${plan.parts[i]!.files.join(", ")}`;
  };
}

/** What does not fit in a web page: small models forget to load what another agent wrote. Only `mine` are looked at, in a project of `files`. */
/** A line of a file that only a module may have. */
const MODULE = /^\s*(?:export\s+(?:default\b|const\b|let\b|var\b|class\b|async\b|function\b|[{*])|import(?:\s+[\w$]|\s*[{*"']))/m;
export function looseEnds(mine: string[], files: string[], read: (file: string) => string, exists: (file: string) => boolean): string[] {
  const own = new Set(mine.map(key)), of = (end: RegExp) => files.filter((f) => end.test(f)), ours = (f: string) => own.has(key(f)), pages = of(/\.html?$/i);
  if (!pages.length) return [];
  const text = new Map(of(/\.(?:html?|[cm]?[jt]sx?|css|json|svelte|vue)$/i).map((f) => [f, read(f)])), ends: string[] = [];
  for (const page of pages.filter(ours)) for (const [tag, ref] of (text.get(page) ?? "").replace(/<!--[\s\S]*?-->/g, "").matchAll(/<(?:script|link|img|audio|source|video)\b[^>]*?\s(?:src|href)\s*=\s*["']?([^"'\s>]+)[^>]*/gi)) {
    let at = ref!.replace(/[?#].*$/, "");
    try { at = decodeURI(at); } catch { /* as it is */ }
    if (!at || /^(?:[a-z][\w+.-]*:|\/)/i.test(at) || /[{$]/.test(at)) continue; // from the web, or filled in later
    const file = path.posix.join(path.posix.dirname(tidy(page)), at);
    if (!exists(file)) ends.push(`${page} loads ${ref}, which does not exist.`);
    else if (/^<script\b/i.test(tag) && !/\stype\s*=\s*["']?module\b/i.test(tag) && MODULE.test([...text].find(([f]) => key(f) === key(file))?.[1] ?? "")) ends.push(`${page} loads ${ref} as a plain script, but ${ref} uses import or export, so the browser refuses it. It needs <script type="module">.`);
  }
  for (const f of of(/\.(?:js|mjs|css)$/i).filter(ours)) {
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
  for (const [f, t] of text) for (const [, one, some, ref] of plain(t).matchAll(/\bimport\s+(?!type\b)(?:([\w$]+)\s*,?\s*)?(?:\{([^}]*)\}|\*\s*as\s+[\w$]+)?\s*from\s*["'](\.[^"'\n]+)["']/g)) {
    const at = path.posix.join(path.posix.dirname(tidy(f)), ref!), file = files.find((g) => ["", ".js", ".mjs", ".ts", ".tsx", ".jsx", "/index.js", "/index.ts"].some((e) => key(g) === key(at + e)));
    const has = file && (ours(f) || ours(file)) && /\.[cm]?[jt]sx?$/i.test(file) ? exportsOf(text.get(file) ?? "") : null;
    if (!has) continue;
    const gone = [...(one ? ["default"] : []), ...(some ?? "").split(",").map((n) => n.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!).filter(Boolean)].filter((n) => !has.includes(n));
    const real = has.filter((n) => n !== "default");
    if (gone.length) ends.push(`${f} imports ${gone.map((n) => (n === "default" ? `a default (${one})` : n)).join(", ")} from ${ref}, which ${has.length ? `only exports ${has.map((n) => (n === "default" ? "a default" : n)).join(", ")}` : "exports nothing"}, so the browser stops there.${gone[0] === "default" && real.length ? ` Write import { ${real.includes(one!) ? one : real[0]} } from "${ref}".` : ""}`);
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
  /** saves a file for an agent that only showed it in its reply */
  save?(file: string, text: string): void;
  onState(i: number, state: State, text: string): void;
  /** tokens per second of all agents together, over the last seconds */
  onSpeed?(perSecond: number): void;
}

const NOTHING = (files: string[], all: boolean) => `${all ? "None of your files exist yet, so nothing of your part is done." : `${files.join(", ")} ${files.length > 1 ? "do" : "does"} not exist yet, so your part is not done.`} Write ${files.join(", ")} now, with the edit_file tool. Text in your answer is not saved anywhere.`;

/** Small models sometimes show a file in their reply instead of writing it. Only blocks that clearly are one of `files`. */
export function shown(reply: string, files: string[]): [string, string][] {
  const out: [string, string][] = [], left = new Set(files), kind = (f: string) => path.posix.extname(f).slice(1).toLowerCase(), same: Record<string, string> = { javascript: "js", typescript: "ts", python: "py", markdown: "md", mjs: "js", jsx: "js", tsx: "ts" };
  const blocks = [...reply.matchAll(/(^|\n)([^\n]*)\n*\n?```([\w+-]*)[^\n]*\n([\s\S]*?)\n```/g)].map((m) => ({ before: m[2]!, lang: same[m[3]!.toLowerCase()] ?? m[3]!.toLowerCase(), code: m[4]! })).filter((b) => b.code.split("\n").length >= 5 && !/\.\.\. ?(rest|existing|remaining|your)|(rest|remaining) of (the|your) code/i.test(b.code));
  const fits = (f: string, lang: string) => !lang || lang === (same[kind(f)] ?? kind(f));
  for (const b of blocks) {
    const near = `${b.before}\n${b.code.split("\n").slice(0, 2).join("\n")}`, named = [...left].filter((f) => near.includes(path.posix.basename(f)) && fits(f, b.lang)), could = [...left].filter((f) => fits(f, b.lang));
    const f = named.length === 1 ? named[0]! : !named.length && could.length === 1 && blocks.filter((c) => fits(could[0]!, c.lang)).length === 1 ? could[0]! : null;
    if (f) { left.delete(f); out.push([f, `${b.code}\n`]); }
  }
  return out;
}

/** All parts at once. Returns what each agent reported, and how much was written. */
export async function work(t: Team): Promise<{ reports: string[]; failed: number; tokens: number; seconds: number }> {
  const n = t.plan.parts.length, each = Math.floor(t.cfg.maxContextTokens / n), may = owners(t.plan), start = Date.now();
  // Together they never need more than the context there is
  const cfg: Config = { ...t.cfg, maxContextTokens: each, maxTokens: Math.min(t.cfg.maxTokens, Math.max(2048, Math.floor(each * 0.3))), verify: "" };
  let tokens = 0, failed = 0;
  const times: number[] = []; // when a token was written
  const wrote = () => times.push(performance.now());
  const speed = setInterval(() => {
    const now = performance.now();
    while (times.length && times[0]! < now - 3000) times.shift();
    if (times.length > 20) t.onSpeed?.((times.length * 1000) / Math.max(1000, now - times[0]!));
  }, 500);
  const reports = await Promise.all(t.plan.parts.map(async (_, i) => {
    let trouble = "";
    const ui: AgentUI = {
      streamDelta() {}, reasoningDelta() {}, queueNote() {}, flushNotes() {}, batchStart() {}, batchEnd() {}, toolStart() {}, toolEnd() {}, note() {}, warn() {}, wrote,
      streamEnd: (s) => { tokens += s.tokensOut; },
      error: (text) => { trouble = text; },
      now: (text) => { if (text) t.onState(i, "working", text); },
    } as AgentUI;
    const { files, task } = t.plan.parts[i]!, missing = () => files.filter((f) => !t.exists(f)), whole = partText(t.goal, t.plan, i);
    let { agent, ctx } = t.hire(cfg, ui), r: TurnResult | null = null;
    const stop = () => agent.cancel();
    t.signal.addEventListener("abort", stop, { once: true });
    t.onState(i, "working", "Starting");
    try {
      const turn = async (text: string, must?: string) => {
        if (t.signal.aborted || r?.cancelled) return;
        r = await agent.runTurn(text, ctx, { approve: (c, why) => t.approve(c, why, t.signal), mayWrite: may(i), must } as Partial<ToolContext>, undefined, true);
        if (!r.cancelled) for (const [f, code] of shown(r.finalText, missing())) if (!may(i)(f)) t.save?.(f, code);
      };
      await turn(whole);
      // Small models sometimes only describe what they would write. Then the next reply has to be a file, and after that someone new tries.
      if (missing().length) await turn(NOTHING(missing(), missing().length === files.length), "edit_file");
      if (missing().length === files.length && !t.signal.aborted) { ({ agent, ctx } = t.hire(cfg, ui)); await turn(`${whole}\n\nBegin now: write the complete ${files[0]} with the edit_file tool.`, "edit_file"); }
    } catch (e: any) { trouble = e?.message ?? String(e); r = null; } finally { t.signal.removeEventListener("abort", stop); }
    const end = r as TurnResult | null, gone = missing(), none = gone.length === files.length, bad = !end || !!end.error || end.cancelled || none;
    if (bad) failed++;
    const todo = gone.length ? ` ${gone.join(", ")} ${gone.length > 1 ? "are" : "is"} missing and nobody else writes ${gone.length > 1 ? "them" : "it"}, so do that first. The task was: ${task}` : "";
    const report = bad ? `did not finish (${end?.cancelled ? "stopped" : end?.error || trouble || "it wrote none of its files"}).${todo || " Its files may be unfinished."}` : `${end!.truncated ? "ran out of steps, so this may be unfinished. " : ""}${end!.finalText.trim().slice(-900) || "no report"}${todo}`;
    t.onState(i, bad ? "failed" : "done", !bad ? gist(end!.finalText) || files.join(", ") : end?.cancelled || t.signal.aborted ? "Stopped" : gone.length ? `${gone.join(", ")} not written yet. The last step does it.` : `Stopped early: ${end?.error || trouble}`);
    return report;
  })).finally(() => clearInterval(speed));
  return { reports, failed, tokens, seconds: (Date.now() - start) / 1000 };
}
