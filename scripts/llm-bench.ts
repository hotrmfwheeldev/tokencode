#!/usr/bin/env bun
/**
 * tokencode — real-LLM benchmark: coding speed vs text speed.
 *
 * What it measures (all numbers are real, taken from the live server):
 *
 *   A. Raw generation throughput (same model, server timings):
 *        - code prompt  : binary-search implementation
 *        - prose prompt : plain-text explanation of the same topic
 *      → tokens/s for code vs prose, prompt-eval tokens/s, median of N rounds.
 *
 *   B. Agent end-to-end coding tasks (through the tokencode engine):
 *        - create-and-run : write hello.py, run it
 *        - fix-bug        : repair a seeded buggy calc.py, verify
 *        - multi-file     : utils.py + main.py, import, run
 *      → wall time, steps, tool ops, tokens, success (checked by executing
 *        the produced files, never by trusting the model).
 *
 *   C. Text task through the same engine (no tools allowed):
 *      → wall time and tokens for a comparable pure-text answer.
 *
 * Usage:
 *   bun run scripts/llm-bench.ts --endpoint http://localhost:8080/v1/chat/completions \
 *        --model qwen2.5-coder-0.5b --out /tmp/bench-0.5b.json [--skip-raw|--skip-agent]
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

// ---------------------------------------------------------------- CLI
function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const ENDPOINT = arg("endpoint", "http://localhost:8080/v1/chat/completions")!;
const MODEL = arg("model", "qwen2.5-coder-0.5b")!;
const OUT = arg("out", `/tmp/tokencode-bench-${MODEL}.json`)!;
const TOKENCODE_ROOT = path.resolve(import.meta.dir, "..");
const ENGINE = path.join(TOKENCODE_ROOT, "src", "index.ts");
const WORK = arg("work", "/tmp/tokencode-bench-work")!;
const ROUNDS = Number(arg("rounds", "3"));
const SKIP_RAW = process.argv.includes("--skip-raw");
const SKIP_AGENT = process.argv.includes("--skip-agent");
const GEN_TOKENS = Number(arg("gen-tokens", "256"));

interface ChatChoice {
  message: { role: string; content: string };
  finish_reason?: string;
}
interface ChatResponse {
  choices: ChatChoice[];
  usage?: { prompt_tokens: number; completion_tokens: number };
  timings?: { prompt_ms?: number; predicted_ms?: number; prompt_per_second?: number; predicted_per_second?: number };
}

async function chat(body: Record<string, unknown>): Promise<ChatResponse> {
  const t0 = performance.now();
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  const json = (await res.json()) as ChatResponse;
  (json as any).wallMs = Math.round(performance.now() - t0);
  return json;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const r1 = (x: number) => Math.round(x * 10) / 10;

// ---------------------------------------------------------------- A. raw
interface RawResult {
  kind: string;
  rounds: number;
  promptTokens: number;
  completionTokens: number[];
  codeTokPerSec: number | null;
  proseTokPerSec: number | null;
  promptEvalTokPerSec: number | null;
  wallMsMedian: number;
}

async function rawBench(kind: "code" | "prose"): Promise<RawResult> {
  const prompt =
    kind === "code"
      ? "Write a Python function binary_search(arr, target) that returns the index of target in a sorted list, or -1 if absent. Include a short usage example under if __name__ == '__main__':."
      : "Write a plain-prose explanation of how binary search works, as you would explain it to a beginner. Do not include any code, only words.";
  const completionTokens: number[] = [];
  const walls: number[] = [];
  let promptTokens = 0;
  let codeTps: number | null = null;
  let proseTps: number | null = null;
  let promptEval: number | null = null;
  for (let i = 0; i < ROUNDS; i++) {
    const r = await chat({
      model: MODEL,
      messages: [{ role: "user", content: prompt }],
      max_tokens: GEN_TOKENS,
      temperature: 0,
      cache_prompt: false,
    });
    promptTokens = r.usage?.prompt_tokens ?? promptTokens;
    const ct = r.usage?.completion_tokens ?? 0;
    completionTokens.push(ct);
    walls.push((r as any).wallMs);
    if (r.timings?.predicted_per_second) {
      const tps = r.timings.predicted_per_second;
      if (kind === "code") codeTps = tps;
      else proseTps = tps;
    }
    if (r.timings?.prompt_per_second) promptEval = r.timings.prompt_per_second;
  }
  return {
    kind,
    rounds: ROUNDS,
    promptTokens,
    completionTokens,
    codeTokPerSec: codeTps !== null ? r1(codeTps) : null,
    proseTokPerSec: proseTps !== null ? r1(proseTps) : null,
    promptEvalTokPerSec: promptEval !== null ? r1(promptEval) : null,
    wallMsMedian: median(walls),
  };
}

// ---------------------------------------------------------------- B. agent
interface AgentResult {
  task: string;
  kind: "coding" | "text";
  wallMs: number;
  exitCode: number;
  steps: number;
  toolOps: number;
  success: boolean;
  check: string;
  genChars: number;
}

const CODE_TASKS: Array<{ id: string; prompt: string; seed?: (dir: string) => void; check: (dir: string) => [boolean, string] }> = [
  {
    id: "create-and-run",
    prompt: "Create a file named hello.py that prints exactly: hello world. Then run it with: python3 hello.py",
    check: (dir) => {
      const r = spawnSync("python3", ["hello.py"], { cwd: dir, encoding: "utf8", timeout: 15000 });
      return [r.stdout?.trim() === "hello world", `python3 hello.py → ${JSON.stringify((r.stdout ?? r.stderr ?? "").trim().slice(0, 60))}`];
    },
  },
  {
    id: "fix-bug",
    prompt: "The file calc.py has a bug: add(a, b) subtracts instead of adding. Fix add so that add(2, 3) returns 5. Verify with: python3 -c \"from calc import add; print(add(2, 3))\"",
    seed: (dir) => fs.writeFileSync(path.join(dir, "calc.py"), "def add(a, b):\n    return a - b\n"),
    check: (dir) => {
      const r = spawnSync("python3", ["-c", "from calc import add; print(add(2, 3))"], { cwd: dir, encoding: "utf8", timeout: 15000 });
      return [r.stdout?.trim() === "5", `add(2,3) → ${JSON.stringify((r.stdout ?? r.stderr ?? "").trim().slice(0, 60))}`];
    },
  },
  {
    id: "multi-file",
    prompt:
      "Create utils.py with a function slugify(s) that lowercases the string and replaces spaces with hyphens. Create main.py that imports slugify from utils and prints slugify('Hello World From Tokencode'). Then run: python3 main.py",
    check: (dir) => {
      const r = spawnSync("python3", ["main.py"], { cwd: dir, encoding: "utf8", timeout: 15000 });
      return [r.stdout?.trim() === "hello-world-from-tokencode", `python3 main.py → ${JSON.stringify((r.stdout ?? r.stderr ?? "").trim().slice(0, 60))}`];
    },
  },
];

const TEXT_TASK =
  "Do not use any tools. Answer in plain prose only: explain, in under 120 words, how you would create a Python script that prints hello world and then run it from a terminal.";

const AGENT_CFG = {
  maxContextTokens: 6000,
  maxSteps: 10,
  maxTokens: 700,
  uiVerbose: false,
};

function runAgent(taskPrompt: string, dir: string, label: string): AgentResult {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return runAgentIn(taskPrompt, dir, label);
}

function runAgentSeeded(taskPrompt: string, dir: string, label: string, seed: (d: string) => void): AgentResult {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  seed(dir);
  return runAgentIn(taskPrompt, dir, label);
}

function runAgentIn(taskPrompt: string, dir: string, label: string): AgentResult {
  const cfgFile = path.join(dir, `.tokencode-bench-config.json`);
  fs.writeFileSync(cfgFile, JSON.stringify({ ...AGENT_CFG, logDir: path.join(dir, ".tokencode", "logs") }));
  const t0 = performance.now();
  const r = spawnSync("bun", [ENGINE, "--quiet", "-p", taskPrompt, "--root", dir, "--model", MODEL, "--config", cfgFile], {
    cwd: dir,
    encoding: "utf8",
    timeout: 420_000,
    env: { ...process.env, NO_COLOR: "1" },
  });
  const wallMs = Math.round(performance.now() - t0);
  fs.rmSync(cfgFile, { force: true });
  const out = (r.stdout ?? "") + (r.stderr ?? "");
  // Pull counters out of the final summary line the engine prints (if any)
  // by parsing the JSONL session log instead — most reliable.
  let steps = 0;
  let toolOps = 0;
  let turnEndFound = false;
  const logsDir = path.join(dir, ".tokencode", "logs");
  if (fs.existsSync(logsDir)) {
    for (const f of fs.readdirSync(logsDir)) {
      try {
        for (const line of fs.readFileSync(path.join(logsDir, f), "utf8").split("\n")) {
          if (!line.trim()) continue;
          const e = JSON.parse(line);
          const d = (e.data ?? e) as { steps?: number; toolOps?: number };
          if (e.event === "turn.end") {
            turnEndFound = true;
            steps += d.steps ?? 0;
            toolOps += d.toolOps ?? 0;
          } else if (e.event === "tool.exec" && !turnEndFound) {
            toolOps += 1;
          }
        }
      } catch {
        /* ignore malformed lines */
      }
    }
  }
  void label;
  return {
    task: label,
    kind: "coding",
    wallMs,
    exitCode: r.status ?? -1,
    steps,
    toolOps,
    success: false,
    check: "",
    genChars: out.length,
  };
}

// ---------------------------------------------------------------- main
const report: Record<string, unknown> = {
  timestamp: new Date().toISOString(),
  endpoint: ENDPOINT,
  model: MODEL,
  host: { cpus: require("node:os").cpus().length, platform: process.platform, memGB: Math.round(require("node:os").totalmem() / 1e9 * 10) / 10 },
};

console.log(`\n=== tokencode real-LLM benchmark — ${MODEL} ===`);
console.log(`host: ${((report.host as any).cpus)} cpus · ${((report.host as any).memGB)} GB RAM · ${process.platform}\n`);

// sanity: server must be up
try {
  const health = await fetch(ENDPOINT.replace("/v1/chat/completions", "/health"), { signal: AbortSignal.timeout(5000) });
  if (!health.ok) throw new Error(`HTTP ${health.status}`);
} catch (e) {
  console.error(`server not reachable: ${e}. Start llama-server first.`);
  process.exit(1);
}

if (!SKIP_RAW) {
  console.log("[A] raw generation — code vs prose …");
  const code = await rawBench("code");
  const prose = await rawBench("prose");
  report.raw = { code, prose };
  const c = code.codeTokPerSec ?? null;
  const p = prose.proseTokPerSec ?? null;
  console.log(`    prompt tokens  : code ${code.promptTokens} · prose ${prose.promptTokens}`);
  console.log(`    gen tok/s      : code ${c ?? "?"} · prose ${p ?? "?"}`);
  console.log(`    prompt eval    : ${code.promptEvalTokPerSec ?? "?"} tok/s`);
  console.log(`    wall median    : code ${code.wallMsMedian} ms · prose ${prose.wallMsMedian} ms\n`);
}

if (!SKIP_AGENT) {
  console.log("[B] agent coding tasks (through tokencode engine) …");
  const agentResults: AgentResult[] = [];
  for (const t of CODE_TASKS) {
    const dir = path.join(WORK, `${MODEL}-${t.id}`);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const res = t.seed ? runAgentSeeded(t.prompt, dir, t.id, t.seed) : runAgent(t.prompt, dir, t.id);
    const [ok, detail] = t.check(dir);
    res.success = ok;
    res.check = detail;
    agentResults.push(res);
    console.log(`    ${ok ? "PASS" : "FAIL"} ${t.id.padEnd(16)} ${res.wallMs} ms · steps ${res.steps} · toolOps ${res.toolOps} · ${detail}`);
  }

  console.log("[C] text task (same engine, no tools) …");
  const tdir = path.join(WORK, `${MODEL}-text`);
  const textRes = runAgent(TEXT_TASK, tdir, "text-answer");
  textRes.kind = "text";
  textRes.success = textRes.exitCode === 0;
  textRes.check = "exit 0";
  agentResults.push(textRes);
  console.log(`    ${textRes.success ? "PASS" : "FAIL"} text-answer      ${textRes.wallMs} ms · ${textRes.genChars} chars output\n`);

  report.agent = agentResults;

  const okCount = agentResults.filter((a) => a.kind === "coding" && a.success).length;
  const coding = agentResults.filter((a) => a.kind === "coding");
  const totalWall = coding.reduce((s, a) => s + a.wallMs, 0);
  const totalOps = coding.reduce((s, a) => s + a.toolOps, 0);
  report.summary = {
    codingTasksPassed: `${okCount}/${coding.length}`,
    codingWallMsTotal: totalWall,
    codingToolOps: totalOps,
    codingOpsPerMin: totalOps > 0 ? r1((totalOps / totalWall) * 60000) : 0,
    textWallMs: textRes.wallMs,
  } as Record<string, unknown>;
  const summary = report.summary as { codingOpsPerMin: number };
  console.log(`[S] summary: coding tasks passed ${okCount}/${coding.length} · ${totalOps} tool ops in ${(totalWall / 1000).toFixed(1)} s · ${summary.codingOpsPerMin} ops/min · text answer ${textRes.wallMs} ms\n`);
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
console.log(`saved → ${OUT}`);
