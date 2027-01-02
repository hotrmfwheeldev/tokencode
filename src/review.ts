/**
 * A look at finished work by the same model in a fresh chat, which knows the request and the changes but not how they came about.
 * In the study behind Modulator (PathGuided, Apache-2.0, see NOTICE) Qwen4 finished 56% of its jobs with such a look and checks, 38% without.
 * The same model alone is no good judge, so only what points at a real line counts, and whoever did the work checks it first.
 */
import type { Agent, AgentUI } from "./agent";
import type { Change } from "./gates";
import { levelsOf } from "./thinking";
import { lineDiff } from "./tools/diff";
import type { Config, ToolContext } from "./types";

/** A mistake. `line` is empty when something is missing, and `seen` says that it was tried out. */
export interface Finding { file: string; line: string; problem: string; seen: boolean }

const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n)} […]` : t);
/** What the one who looks gets: the request, what was changed, and what has been checked. */
export function briefFor(request: string, earlier: string[], changes: Change[], state: string): string {
  let room = 24_000;
  const shown = changes.map((c) => {
    const flat = (t: string) => t.replaceAll("\r\n", "\n");
    if (c.now === null) return `=== ${c.path} (deleted)`;
    const text = c.before === null ? flat(c.now) : lineDiff(flat(c.before), flat(c.now)), part = text.slice(0, Math.min(room, 10_000));
    room -= part.length;
    return `=== ${c.path} (${c.before === null ? "new, the whole file" : "changes: + is new, - is gone"}${part.length < text.length ? ", only the beginning, so read the file" : ""})\n${part}`;
  });
  return `You look at finished work with fresh eyes. Somebody else did it, and you have not seen how. Find out whether it does what was asked, and where it goes wrong.

The request:
"""
${clip(request, 6000)}
"""
${earlier.length ? `Earlier in the same chat the user had asked:\n${earlier.map((e) => `- ${clip(e.replace(/\s+/g, " "), 500)}`).join("\n")}\n` : ""}
What was changed for it:
${shown.join("\n\n")}

Checked so far: ${state}

Do this, several calls in one response:
1. Write a short list of every single thing the request asks for. For each, find the lines that do it.
2. Search where the changed functions and files are used, and read those places: do names, arguments and results still fit?
3. Run what can be run, and try what nobody has tried: empty or wrong input, none, one and very many, doing it twice, stopping halfway.
You cannot change any files, and need not. Only what really goes wrong counts, or what was asked for and is missing. Matters of taste do not count, nor do wishes that are not in the request. Good work often has nothing wrong with it. Then say so.`;
}

const ASK = `List the mistakes you are sure of, the worst first and at most 5, as JSON:
"file": the file it is in.
"line": one line of that file, copied exactly, where it goes wrong. "" if something that was asked for is missing.
"problem": in one or two sentences what goes wrong, and with which input or step.
"kind": "wrong" if it gives a wrong result or an error, "missing" if something from the request was not done, "taste" for everything else.
"seen": true only if you ran it and saw it go wrong.
An empty list is a good answer if nothing is wrong.`;
const FINDINGS = { response_format: { type: "json_schema", json_schema: { name: "findings", schema: {
  type: "object", required: ["findings"], additionalProperties: false,
  properties: { findings: { type: "array", maxItems: 5, items: { type: "object", required: ["file", "line", "problem", "kind", "seen"], additionalProperties: false, properties: { file: { type: "string", maxLength: 200 }, line: { type: "string", maxLength: 300 }, problem: { type: "string", maxLength: 600 }, kind: { enum: ["wrong", "missing", "taste"] }, seen: { type: "boolean" } } } } },
} } } };

/** Only findings that point at something real: a model makes up mistakes as easily as anything else. */
export function readFindings(text: string, read: (file: string) => string, exists: (file: string) => boolean): Finding[] {
  let raw: any;
  try { raw = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)); } catch { return []; }
  const flat = (t: string) => t.replace(/^\s*(?:\d+\s*[|:]|[+-](?=\s))\s*/, "").replace(/\s+/g, " ").trim(), out: Finding[] = [];
  for (const f of Array.isArray(raw?.findings) ? raw.findings : []) {
    const file = String(f?.file ?? "").trim().replaceAll("\\", "/").replace(/^\.\//, ""), line = flat(String(f?.line ?? "")), problem = String(f?.problem ?? "").trim();
    if (f?.kind === "taste" || problem.length < 15 || !file) continue;
    if (line ? !exists(file) || !read(file).replace(/\s+/g, " ").includes(line) : f?.kind !== "missing") continue;
    if (out.some((o) => o.problem === problem || (o.file === file && !!line && o.line === line))) continue;
    out.push({ file, line, problem, seen: f?.seen === true });
  }
  return out.slice(0, 5);
}
export const findingsText = (all: Finding[]) => `Somebody who has not seen this chat looked at your work and says:
${all.map((f, i) => `${i + 1}. ${f.file}${f.line ? `, at \`${clip(f.line, 160)}\`` : ""}: ${f.problem}${f.seen ? " (They ran it and saw this.)" : ""}`).join("\n")}
These are claims, and some may be wrong. Check each one in the code or by running it, against what the user asked for. Fix those that are right, leave the rest alone, and change nothing else. Then run the checks again and write your reply to the user, as if for the first time: what was done, not what somebody said about it.`;

export interface Look {
  brief: string;
  cfg: Config;
  signal: AbortSignal;
  /** an agent with a fresh conversation, which talks to `ui` */
  hire(cfg: Config, ui: AgentUI): { agent: Pick<Agent, "runTurn" | "cancel" | "ask">; ctx: Parameters<Agent["runTurn"]>[1] };
  read(file: string): string;
  exists(file: string): boolean;
  approve?: ToolContext["approve"];
  revive?: ToolContext["revive"];
  now?(text: string): void;
}
const STEPS = 12, TOOLS = ["read_file", "search_code", "list_files", "outline", "run_shell", "check_job"];
const CUT = "The look at the work did not come to an end.";
/** For `aside()`. */
export const TOO_LONG = "This chat is long and the engine cannot keep what it has read of it, so nobody looks at the work in a second chat.";
export async function look(t: Look): Promise<Finding[] | string> {
  // "Extra high" thinks as long as it can, which is for the work itself.
  const level = t.cfg.thinking && levelsOf(t.cfg.thinks).includes("high") ? "high" as const : t.cfg.thinking, cfg: Config = { ...t.cfg, thinking: level, maxSteps: STEPS, verify: "" };
  let trouble = false;
  const ui = {
    streamDelta() {}, reasoningDelta() {}, queueNote() {}, flushNotes() {}, batchStart() {}, batchEnd() {}, toolStart() {}, toolEnd() {}, note() {}, warn() {}, streamEnd() {},
    error: () => { trouble = true; }, now: (text: string) => { if (text) t.now?.(`Fresh eyes: ${text}`); },
  } as AgentUI;
  const { agent, ctx } = t.hire(cfg, ui), stop = () => agent.cancel();
  t.signal.addEventListener("abort", stop, { once: true });
  try {
    const no = "You only look at this work. Nothing may be changed, so describe what is wrong instead.";
    const r = await agent.runTurn(t.brief, ctx, { only: TOOLS, onlyWhy: no, mayWrite: () => no, approve: t.approve, revive: t.revive } as Partial<ToolContext>, undefined, true);
    if (r.cancelled || r.error || trouble || t.signal.aborted) return CUT;
    t.now?.("Fresh eyes: writing down what was found");
    return readFindings(await agent.ask(ctx, ASK, FINDINGS, t.signal), t.read, t.exists);
  } catch { return CUT; } finally { t.signal.removeEventListener("abort", stop); }
}
