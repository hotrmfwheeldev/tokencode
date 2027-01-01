/**
 * tokencode — performance benchmarks.
 *
 * Modes:
 *   --mock     engine-overhead benchmark against the in-repo mock server
 *              (measures scheduling/execution/compaction cost with zero model
 *              latency — an honest LOWER BOUND on engine overhead)
 *   --memory   measures idle memory: Bun baseline RSS vs tokencode idle RSS
 *   --endpoint runs two real tasks against a live llama.cpp endpoint
 *              (requires the local server; results depend on the model)
 *
 * All numbers printed are measured on this machine, this run. Nothing is
 * hardcoded or extrapolated.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { makeEngine, rmTree, makeTmpProject } from "../test/helpers";
import type { MockChunk } from "../test/mock-server";
import { Metrics } from "../src/metrics";
import { loadConfig } from "../src/config";
import { createLogger } from "../src/log";
import { LockManager } from "../src/locks";
import { JobManager } from "../src/jobs";
import { ToolRegistry, CORE_TOOL_DEFS } from "../src/tools";
import { Scheduler } from "../src/scheduler";
import { RepoScanner } from "../src/repo";
import { ContextManager } from "../src/context";
import { InferenceClient } from "../src/inference/client";
import { Agent } from "../src/agent";
import { buildEnvMessage, systemMessage } from "../src/prompt";
import type { AgentUI } from "../src/agent";
import { createMockServer, type MockHandlerResult } from "../test/mock-server";

class BenchUI implements AgentUI {
  events: string[] = [];
  banner(_l: string[]): void {}
  info(m: string): void {
    this.events.push(m);
  }
  warn(m: string): void {
    this.events.push(m);
  }
  error(m: string): void {
    this.events.push(m);
  }
  note(m: string): void {
    this.events.push(m);
  }
  queueNote(_m: string): void {}
  flushNotes(): void {}
  streamDelta(_t: string): void {}
  reasoningDelta(_t: string): void {}
  streamEnd(_i: any): void {}
  batchStart(_t: number): void {}
  toolStart(_n: string, _t2: string): void {}
  toolEnd(_n: string, _t2: string, _ms: number, _ok: boolean, _b: string): void {}
  batchEnd(_ops: number, _ms: number, _peak: number): void {}
  prompt(): void {}
  setBusy(_b: boolean): void {}
  close(): void {}
  handleCancel(): boolean {
    return false;
  }
}

// --------------------------------------------------------------------------
// Mock scenario: a realistic "codebase tour + edit + verify" workload that
// exercises batching (10+ ops in productive cycles) without model latency.
// --------------------------------------------------------------------------

function benchScenario(rootDir: string): (body: any, state: { count: number }) => MockHandlerResult {
  void rootDir;
  return (_body, state) => {
    const n = ((state.count - 1) % 4) + 1; // cycle of 4 requests per task
    const chunks: MockChunk[] = [];
    const call = (i: number, name: string, args: any) => ({
      tool: { index: i, id: `b_${state.count}_${i}`, name, args: JSON.stringify(args) },
    });
    if (n === 1) {
      // one productive cycle: 6 reads + 1 search = 7 ops (task entry)
      chunks.push({ content: "Scanning.\n" });
      for (let i = 0; i < 6; i++) chunks.push(call(i, "read_file", { path: i % 2 ? "src/index.ts" : "src/util.ts" }));
      chunks.push(call(6, "search_code", { pattern: "function" }));
      chunks.push({ finish: "tool_calls" });
    } else if (n === 2) {
      // second cycle: 3 more ops (2 edits + independent shell query)
      chunks.push({ content: "Editing.\n" });
      chunks.push(call(0, "edit_file", { path: "bench_a.txt", content: `a ${state.count}\n` }));
      chunks.push(call(1, "edit_file", { path: "bench_b.txt", content: `b ${state.count}\n` }));
      chunks.push(call(2, "run_shell", { command: "echo ok", independent: true }));
      chunks.push({ finish: "tool_calls" });
    } else if (n === 3) {
      chunks.push({ content: "Verifying.\n" });
      chunks.push(call(0, "run_shell", { command: "cat bench_a.txt bench_b.txt" }));
      chunks.push(call(1, "check_job", { job_id: "j1", wait_ms: 200 }));
      chunks.push({ finish: "tool_calls" });
    } else {
      chunks.push({ content: `Task ${state.count} complete: inspected, edited, verified.` });
      chunks.push({ usage: { prompt_tokens: 4200 + state.count, completion_tokens: 180 } });
      chunks.push({ finish: "stop" });
    }
    return chunks;
  };
}

async function benchMock(tasks: number): Promise<void> {
  const scenario = benchScenario(".");
  const server = createMockServer(scenario as any);
  const root = await makeTmpProject();
  // give the workload real files to read
  for (let i = 0; i < 8; i++) {
    fs.writeFileSync(path.join(root, `src/file${i}.ts`), `export const v${i} = ${i};\nfunction f${i}() {}\n`.repeat(20));
  }

  const loaded = loadConfig(root, { endpoint: server.url, model: "bench-mock", maxSteps: 12, toolConcurrency: 8 });
  const cfg = loaded.config;
  const log = createLogger(null, "bench");
  const metrics = new Metrics();
  const locks = new LockManager();
  const ui = new BenchUI();
  const jobs = new JobManager(log, { maxJobs: 32 });
  const registry = new ToolRegistry(CORE_TOOL_DEFS);
  const scheduler = new Scheduler(registry, locks, jobs, ui, metrics, log, cfg.toolConcurrency);
  const repo = new RepoScanner(root, log);
  const scan = await repo.scan();
  repo.setInitial(scan);
  const ctxMgr = new ContextManager(cfg, log);
  ctxMgr.setSystem(systemMessage(cfg, false));
  ctxMgr.setEnv(buildEnvMessage(cfg, scan));
  const client = new InferenceClient(cfg, log, metrics);
  const agent = new Agent({ cfg, client, registry, scheduler, jobs, locks, metrics, repo, log }, ui);

  const wallStart = Date.now();
  let opsDone = 0;
  let tasksOk = 0;
  for (let t = 0; t < tasks; t++) {
    const r = await agent.runTurn(`bench task ${t + 1}: inspect the code, make a small edit, verify it`, ctxMgr);
    if (!r.error) {
      tasksOk += 1;
      opsDone += r.toolOps;
    }
  }
  const wallMs = Date.now() - wallStart;
  const s = metrics.snapshot();

  console.log("\n=== tokencode engine benchmark (mock inference — measures ENGINE overhead only) ===");
  console.log(`tasks completed        ${tasksOk}/${tasks}`);
  console.log(`wall time              ${(wallMs / 1000).toFixed(2)}s`);
  console.log(`model requests         ${s.requests}`);
  console.log(`tool operations        ${s.toolOps} (${opsDone} counted in turns)`);
  console.log(`successful ops/min     ${(opsDone / (wallMs / 60_000)).toFixed(1)} ops/min`);
  console.log(`peak concurrency       ${s.peakConcurrency} (limit ${cfg.toolConcurrency})`);
  console.log(`avg batch time         ${s.batches ? ((wallMs / s.batches) | 0) : 0}ms`);
  console.log(`context (last)         ${s.contextTokensLast ?? "?"} tok`);
  console.log(`compactions            ${s.compactions}`);
  console.log(`process rss            ${(s.rssBytes / 1024 / 1024).toFixed(1)} MB`);
  console.log("");
  console.log("NOTE: with a real model the wall time is dominated by token generation;");
  console.log("this run isolates scheduling, tool execution and context handling cost.");

  jobs.disposeAll();
  await server.close();
  await rmTree(root);
}

// --------------------------------------------------------------------------
// Memory: Bun baseline vs tokencode idle
// --------------------------------------------------------------------------

function measureBunBaseline(): Promise<number> {
  return new Promise((resolve) => {
    const proc = spawn("bun", ["-e", 'await new Promise(r=>setTimeout(r,400)); console.log(process.memoryUsage().rss)'], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let out = "";
    proc.stdout!.on("data", (d) => (out += d));
    proc.on("exit", () => {
      const n = Number(out.trim().split("\n").pop());
      resolve(Number.isFinite(n) ? n : NaN);
    });
  });
}

async function benchMemory(): Promise<void> {
  console.log("measuring Bun baseline…");
  const baseline = await measureBunBaseline();
  console.log(`bun baseline rss: ${(baseline / 1024 / 1024).toFixed(1)} MB`);

  // Boot the full engine (services + repo scan), then idle.
  const root = await makeTmpProject();
  const loaded = loadConfig(root, { endpoint: "http://localhost:59999/v1/chat/completions" });
  const log = createLogger(null, "mem");
  const metrics = new Metrics();
  const locks = new LockManager();
  const jobs = new JobManager(log, { maxJobs: 8 });
  const registry = new ToolRegistry(CORE_TOOL_DEFS);
  const repo = new RepoScanner(root, log);
  const scan = await repo.scan();
  repo.setInitial(scan);
  const ctxMgr = new ContextManager(loaded.config, log);
  ctxMgr.setSystem(systemMessage(loaded.config, false));
  ctxMgr.setEnv(buildEnvMessage(loaded.config, scan));
  const client = new InferenceClient(loaded.config, log, metrics);
  const agent = new Agent({ cfg: loaded.config, client, registry, scheduler: new Scheduler(registry, locks, jobs, new BenchUI(), metrics, log, 8), jobs, locks, metrics, repo, log }, new BenchUI());
  void agent;
  await new Promise((r) => setTimeout(r, 800)); // settle
  const rss = process.memoryUsage().rss;
  const heap = process.memoryUsage().heapUsed;
  console.log(`tokencode idle rss:   ${(rss / 1024 / 1024).toFixed(1)} MB (heap used ${(heap / 1024 / 1024).toFixed(1)} MB)`);
  console.log(`engine overhead:  ${((rss - baseline) / 1024 / 1024).toFixed(1)} MB above bun baseline`);
  console.log(`host total ram:   ${(os.totalmem() / 1024 / 1024 / 1024).toFixed(1)} GB`);
  jobs.disposeAll();
  await rmTree(root);
}

// --------------------------------------------------------------------------
// Real endpoint mode
// --------------------------------------------------------------------------

async function benchReal(endpointFlag: string | undefined): Promise<void> {
  const root = await makeTmpProject();
  const endpoint = endpointFlag ?? loadConfig(root).config.endpoint;
  console.log(`running two real tasks against ${endpoint} (model must be up)`);
  const loaded = loadConfig(root, { endpoint });
  const cfg = loaded.config;
  const log = createLogger(null, "bench-real");
  const metrics = new Metrics();
  const locks = new LockManager();
  const ui = new BenchUI();
  const jobs = new JobManager(log, { maxJobs: 16 });
  const registry = new ToolRegistry(CORE_TOOL_DEFS);
  const scheduler = new Scheduler(registry, locks, jobs, ui, metrics, log, cfg.toolConcurrency);
  const repo = new RepoScanner(root, log);
  const scan = await repo.scan();
  repo.setInitial(scan);
  const ctxMgr = new ContextManager(cfg, log);
  ctxMgr.setSystem(systemMessage(cfg, cfg.fallbackToolParse));
  ctxMgr.setEnv(buildEnvMessage(cfg, scan));
  const client = new InferenceClient(cfg, log, metrics);
  const agent = new Agent({ cfg, client, registry, scheduler, jobs, locks, metrics, repo, log }, ui);

  const tasks = [
    "read package.json and src/index.ts, then summarize what this project does in two sentences",
    "add a comment line '// reviewed by tokencode' at the top of src/util.ts and verify with run_shell cat",
  ];
  const wallStart = Date.now();
  for (const t of tasks) {
    const r = await agent.runTurn(t, ctxMgr);
    console.log(`task done in ${(r.wallMs / 1000).toFixed(1)}s · steps ${r.steps} · ops ${r.toolOps}${r.error ? ` · ERROR ${r.error}` : ""}`);
  }
  const s = metrics.snapshot();
  console.log("\n=== real endpoint results (measured, model-dependent) ===");
  console.log(`wall time          ${((Date.now() - wallStart) / 1000).toFixed(1)}s`);
  console.log(`requests           ${s.requests}`);
  console.log(`ttft avg           ${s.ttftAvgMs ? s.ttftAvgMs.toFixed(0) : "?"}ms`);
  console.log(`tokens/s avg       ${s.tokensPerSecAvg.toFixed(1)}`);
  console.log(`tool ops           ${s.toolOps} · ${((s.toolOps / ((Date.now() - wallStart) / 60_000)) || 0).toFixed(1)} ops/min`);
  console.log(`context (last)     ${s.contextTokensLast ?? "?"} tok`);
  jobs.disposeAll();
  await rmTree(root);
}

// --------------------------------------------------------------------------

const argv = process.argv.slice(2);
if (argv.includes("--mock")) {
  const tIdx = argv.indexOf("--tasks");
  await benchMock(tIdx !== -1 ? Number(argv[tIdx + 1]) : 6);
} else if (argv.includes("--memory")) {
  await benchMemory();
} else if (argv.includes("--endpoint")) {
  const eIdx = argv.indexOf("--endpoint");
  await benchReal(eIdx !== -1 && !argv[eIdx + 1]?.startsWith("-") ? argv[eIdx + 1] : undefined);
} else {
  console.log("usage: bun run scripts/bench.ts [--mock | --memory | --endpoint [url]]");
  console.log("  --mock            engine-overhead benchmark vs in-repo mock server");
  console.log("  --memory          idle memory footprint vs bun baseline");
  console.log("  --endpoint [url]  run real tasks against a live llama.cpp server");
  process.exit(1);
}
