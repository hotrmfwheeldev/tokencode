/**
 * Benchmark: the same speed test and coding tasks for each model. Answers are graded by checks the model
 * never sees, in a separate process. The model gets file tools only, in a temporary folder, so nothing it
 * asks for needs approval or an installed compiler.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Agent, type AgentUI } from "./agent";
import { ContextManager } from "./context";
import { InferenceClient } from "./inference/client";
import { JobManager } from "./jobs";
import { LockManager } from "./locks";
import { createLogger } from "./log";
import { Metrics } from "./metrics";
import { buildEnvMessage, systemMessage } from "./prompt";
import { RepoScanner } from "./repo";
import { Scheduler } from "./scheduler";
import { CORE_TOOL_DEFS, ToolRegistry } from "./tools";
import type { Config } from "./types";

export interface Task {
  id: string; name: string; prompt: string; files: Record<string, string>;
  /** Module code ending in `checks`, a list of functions that return [got, wanted]. */
  checks: string;
}
export const TASKS: Task[] = [
  {
    id: "function", name: "Write a function", files: {},
    prompt: 'Create duration.js that exports a function toSeconds(text). It turns text such as "1h 30m", "2m 5s", "1h1m1s" or "5 m" into a number of seconds. Units are h, m and s, each used at most once and in that order. Return null for empty or invalid text.',
    checks: `import { toSeconds as f } from "./duration.js";
const checks = [["1h 30m",5400],["45s",45],["2m 5s",125],["1h1m1s",3661],["5 m",300],["",null],["abc",null],["5x",null],["5m abc",null]].map(([a, b]) => () => [f(a), b]);`,
  },
  {
    id: "bug", name: "Fix a bug",
    files: { "cart.js": `/** Price in cents after an optional percentage discount. Orders of 5000 or more ship free, otherwise 499 is added. */
export function total(items, discount = 0) {
  let sum = 0;
  for (let i = 0; i <= items.length - 1; i++) sum += items[i].price;
  const shipping = sum > 5000 ? 0 : 499;
  return Math.round(sum + shipping - (sum + shipping) * discount / 100);
}
` },
    prompt: "Customers report wrong totals from total() in cart.js. Each item has a price and a quantity (qty). The discount must apply to the items and never to shipping. Free shipping is decided by the amount after the discount. Fix it so it does what its comment says.",
    checks: `import { total as f } from "./cart.js";
const checks = [[[[{price:1000,qty:2}]],2499],[[[{price:2500,qty:2}]],5000],[[[{price:1000,qty:1}],10],1399],[[[{price:5000,qty:1}],10],4999],[[[{price:6000,qty:1}],10],5400],[[[{price:333,qty:1}],50],666]].map(([a, b]) => () => [f(...a), b]);`,
  },
  {
    id: "files", name: "Change several files",
    files: {
      "store.js": `const notes = [];
let next = 1;

export function add(text) {
  const note = { id: next++, text };
  notes.push(note);
  return note;
}

export function all() {
  return notes;
}
`,
      "format.js": "export function line(note) {\n  return `#${note.id} ${note.text}`;\n}\n",
      "app.js": `import { add, all } from "./store.js";
import { line } from "./format.js";

export function run(command, arg) {
  if (command === "add") return line(add(arg));
  if (command === "list") return all().map(line).join("\\n");
  return "unknown command";
}
`,
    },
    prompt: 'Add pinned notes to this app. run("pin", id) pins the note with that id and returns its line, or returns "no such note". A pinned note has " *" at the end of its line. run("list") shows pinned notes first, and otherwise keeps the order in which notes were added. Everything else must keep working.',
    checks: `import { run } from "./app.js";
run("add", "a"); run("add", "b"); run("add", "c");
const before = run("list"), pin = run("pin", 2), one = run("list"); run("pin", 3);
const two = run("list"), none = run("pin", 9), added = run("add", "d"), last = run("list");
const checks = [[before,"#1 a\\n#2 b\\n#3 c"],[pin,"#2 b *"],[one,"#2 b *\\n#1 a\\n#3 c"],[two,"#2 b *\\n#3 c *\\n#1 a"],[none,"no such note"],[added,"#4 d"],[last,"#2 b *\\n#3 c *\\n#1 a\\n#4 d"],[run("x"),"unknown command"]].map((c) => () => c);`,
  },
  {
    id: "parser", name: "Parse a file format", files: {},
    prompt: 'Create csv.js that exports a function parse(text) returning an array of rows, each an array of strings. Fields are separated by commas. A field may be wrapped in double quotes, and may then contain commas, line breaks, and a double quote written as two double quotes. Lines end with \\n or \\r\\n. A line break at the very end does not add a row. Empty text gives an empty array. Do not use any packages.',
    checks: `import { parse as f } from "./csv.js";
const checks = [["a,b\\nc,d",[["a","b"],["c","d"]]],["",[]],["a,b\\r\\n",[["a","b"]]],['"a,b",c',[["a,b","c"]]],['"say ""hi""",x',[['say "hi"',"x"]]],['"two\\nlines",z\\n',[["two\\nlines","z"]]],["a,,c",[["a","","c"]]],['"",b',[["","b"]]],["a,",[["a",""]]]].map(([a, b]) => () => [f(a), b]);`,
  },
  {
    id: "async", name: "Handle async work", files: {},
    prompt: "Create pool.js that exports an async function pool(jobs, limit). jobs is an array of functions that return promises. Run them with at most limit running at the same time, and start the next one as soon as one finishes. Resolve to an array in the order of jobs, with { ok: true, value } for each success and { ok: false, error } for each failure, where error is the thrown value. A failed job must not stop the others.",
    checks: `import { pool } from "./pool.js";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let now = 0, top = 0; const order = [];
const job = (ms, v, bad) => async () => { now++; top = Math.max(top, now); order.push(v); await wait(ms); now--; if (bad) throw v; return v; };
const out = await pool([job(120, 1), job(20, 2), job(20, 3, true), job(20, 4), job(20, 5)], 2);
const sync = await pool([() => { throw "now"; }, async () => 7], 3), empty = await pool([], 2);
const checks = [[out,[{ok:true,value:1},{ok:true,value:2},{ok:false,error:3},{ok:true,value:4},{ok:true,value:5}]],[top,2],[order,[1,2,3,4,5]],[sync,[{ok:false,error:"now"},{ok:true,value:7}]],[empty,[]]].map((c) => () => c);`,
  },
];

export interface TaskResult { id: string; name: string; ok: boolean; ms: number; note: string }
export interface Result {
  engine: string; model: string; at: number; context: number;
  /** tokens per second */
  text: number; code: number;
  tasks: TaskResult[]; passed: number; total: number; ms: number; error?: string;
}
export interface Progress { model: string; step: string; done: number; total: number }

/** Runs the checks in their own process, because the code under test may hang or crash. */
export async function grade(dir: string, t: Task, ms = 15_000): Promise<{ ok: boolean; note: string }> {
  const key = crypto.randomUUID(), file = path.join(dir, `check-${key}.mjs`);
  fs.writeFileSync(file, `import { isDeepStrictEqual as same } from "node:util";
${t.checks}
let passed = 0;
for (const c of checks) try { const [got, want] = await c(); if (same(got, want)) passed++; } catch {}
console.log("\\n${key} " + passed + " " + checks.length);
process.exit(0);
`);
  const env: Record<string, string> = { BUN_BE_BUN: "1" }; // the installed program contains Bun, so nothing else is needed
  for (const k of ["PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR"]) if (process.env[k]) env[k] = process.env[k]!;
  const p = Bun.spawn([process.execPath, file], { cwd: dir, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: ms, killSignal: "SIGKILL", windowsHide: true });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  const m = out.match(new RegExp(`${key} (\\d+) (\\d+)`));
  if (m) return { ok: m[1] === m[2], note: `${m[1]} of ${m[2]} checks passed` };
  if (p.signalCode) return { ok: false, note: "The code did not finish." };
  const missing = err.match(/Cannot find module '\.\/([\w.-]+)'/)?.[1];
  if (missing) return { ok: false, note: `${missing} was not created.` };
  return { ok: false, note: err.match(/^.*(?:error|Error).*$/m)?.[0].trim().slice(0, 160) || "The code did not run." };
}

const quiet = new Proxy({}, { get: () => () => undefined }) as AgentUI;
const TOOLS = ["read_file", "edit_file", "search_code", "outline", "list_files"];

async function runTask(base: Config, t: Task, signal: AbortSignal, limitMs: number): Promise<TaskResult> {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-benchmark-")));
  const started = Date.now();
  const end = (ok: boolean, note: string): TaskResult => ({ id: t.id, name: t.name, ok, ms: Date.now() - started, note });
  let agent: Agent | null = null, late = false;
  const stop = () => agent?.cancel(), timer = setTimeout(() => { late = true; stop(); }, limitMs);
  signal.addEventListener("abort", stop);
  try {
    fs.writeFileSync(path.join(dir, "package.json"), '{ "name": "benchmark", "type": "module" }\n');
    for (const [f, text] of Object.entries(t.files)) fs.writeFileSync(path.join(dir, f), text);
    const cfg: Config = { ...base, verify: "", maxSteps: Math.min(base.maxSteps, 20) }, log = createLogger(null, "benchmark");
    const metrics = new Metrics(), locks = new LockManager(), jobs = new JobManager(log, { maxJobs: 1, shell: cfg.shell });
    const registry = new ToolRegistry(CORE_TOOL_DEFS.filter((d) => TOOLS.includes(d.name)));
    const scheduler = new Scheduler(registry, locks, jobs, quiet, metrics, log, cfg.toolConcurrency);
    const repo = new RepoScanner(dir, log), scan = await repo.scan();
    repo.setInitial(scan);
    const ctx = new ContextManager(cfg, log);
    ctx.setSystem(systemMessage(cfg, cfg.fallbackToolParse));
    ctx.setEnv(buildEnvMessage(cfg, scan));
    agent = new Agent({ cfg, client: new InferenceClient(cfg, log, metrics), registry, scheduler, jobs, locks, metrics, repo, log }, quiet);
    if (signal.aborted) throw new Error("stopped");
    const r = await agent.runTurn(`${t.prompt}\n\nThis is plain JavaScript with ES modules. You cannot run commands here. Your files are tested when you finish.`, ctx);
    if (signal.aborted) throw new Error("stopped");
    const ms = Date.now() - started; // grading is not the model's time
    if (late) return { ...end(false, `Not finished after ${Math.round(limitMs / 60_000)} minutes.`), ms };
    if (r.error) return { ...end(false, r.error.slice(0, 160)), ms };
    return { ...end(false, ""), ...(await grade(dir, t)), ms };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* still open on Windows: the system clears its temporary folder */ }
  }
}

const SPEED = {
  text: "Explain to a beginner how a lighthouse works and why ships needed them. Write about 250 words of plain prose, with no lists and no code.",
  code: "Write a JavaScript class LinkedList with push, pop, insertAt, removeAt, indexOf, reverse and toArray. Reply with the code only.",
};
async function speed(base: Config, prompt: string, signal: AbortSignal): Promise<number> {
  const cfg = { ...base, maxTokens: Math.min(base.maxTokens, 400) };
  const r = await new InferenceClient(cfg, createLogger(null, "benchmark"), new Metrics()).chat({ messages: [{ role: "user", content: prompt }], signal });
  if (!r.content && !r.reasoning) throw new Error("The model gave an empty reply.");
  return r.genMs > 0 ? r.tokensOut / (r.genMs / 1000) : 0;
}

/** Everything for the model `cfg` points at now. Throws only when stopped. */
export async function benchmark(cfg: Config, names: { engine: string; model: string }, signal: AbortSignal, progress: (step: string, done: number) => void, tasks = TASKS, limitMs = 600_000): Promise<Result> {
  const r: Result = { ...names, at: Date.now(), context: cfg.maxContextTokens, text: 0, code: 0, tasks: [], passed: 0, total: tasks.length, ms: 0 };
  try {
    progress("Measuring speed", 0);
    r.text = await speed(cfg, SPEED.text, signal);
    r.code = await speed(cfg, SPEED.code, signal);
  } catch (e: any) {
    if (signal.aborted) throw e;
    return { ...r, error: String(e.message).slice(0, 300) };
  }
  for (const [i, t] of tasks.entries()) {
    progress(t.name, i + 1);
    const one = await runTask(cfg, t, signal, limitMs);
    r.tasks.push(one);
    r.ms += one.ms;
    if (one.ok) r.passed++;
  }
  return r;
}

const store = () => path.join(process.env.TOKENCODE_HOME ?? path.join(os.homedir(), ".tokencode"), "benchmarks.json");
/** The latest result of each model: most tasks solved first, then the quickest. */
export function results(): Result[] {
  let list: Result[] = [];
  try { list = JSON.parse(fs.readFileSync(store(), "utf8")); } catch { /* none yet */ }
  return (Array.isArray(list) ? list : []).sort((a, b) => Number(!!a.error) - Number(!!b.error) || b.passed - a.passed || a.ms - b.ms);
}
export function keep(r: Result): void {
  fs.mkdirSync(path.dirname(store()), { recursive: true });
  fs.writeFileSync(store(), JSON.stringify([...results().filter((x) => x.engine !== r.engine || x.model !== r.model), r]));
}
