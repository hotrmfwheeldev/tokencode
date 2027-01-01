/**
 * tokencode — test helpers: temp project builder + full engine wiring.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config";
import { createLogger } from "../src/log";
import { Metrics } from "../src/metrics";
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
import type { Config } from "../src/types";
import { createMockServer, type MockChunk, type MockHandlerResult } from "./mock-server";

export async function makeTmpProject(): Promise<string> {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tokencode-test-"));
  await fs.promises.mkdir(path.join(root, "src"), { recursive: true });
  await fs.promises.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ name: "demo-app", version: "1.0.0", scripts: { test: "echo ok" } }, null, 2)
  );
  await fs.promises.writeFile(
    path.join(root, "src", "index.ts"),
    ["export function main(): void {", "  console.log(greet('world'));", "}", "", "function greet(who: string): string {", "  return `hello ${who}`;", "}", ""].join("\n")
  );
  await fs.promises.writeFile(
    path.join(root, "src", "util.ts"),
    ["export function add(a: number, b: number): number {", "  return a + b;", "}", "", "export function mul(a: number, b: number): number {", "  return a * b;", "}", ""].join("\n")
  );
  await fs.promises.writeFile(path.join(root, "README.md"), "# demo app\n\nA tiny project used by tokencode tests.\n");
  return root;
}

export async function rmTree(p: string): Promise<void> {
  await fs.promises.rm(p, { recursive: true, force: true });
}

/** UI that records everything for assertions. */
export class RecorderUI implements AgentUI {
  events: string[] = [];
  deltas: string[] = [];
  reasoning: string[] = [];
  toolEnds: Array<{ name: string; target: string; ms: number; ok: boolean; brief: string }> = [];
  batchEnds: Array<{ ops: number; ms: number; peak: number }> = [];
  streamEnds: Array<any> = [];
  notes: string[] = [];

  banner(_l: string[]): void {}
  info(msg: string): void {
    this.events.push(`info:${msg}`);
  }
  warn(msg: string): void {
    this.events.push(`warn:${msg}`);
  }
  error(msg: string): void {
    this.events.push(`error:${msg}`);
  }
  note(msg: string): void {
    this.notes.push(msg);
    this.events.push(`note:${msg}`);
  }
  queueNote(msg: string): void {
    this.notes.push(msg);
  }
  flushNotes(): void {
    while (this.notes.length) this.events.push(`jobnote:${this.notes.shift()}`);
  }
  streamDelta(t: string): void {
    this.deltas.push(t);
  }
  reasoningDelta(t: string): void {
    this.reasoning.push(t);
  }
  streamEnd(info: any): void {
    this.streamEnds.push(info);
  }
  batchStart(_t: number): void {}
  toolStart(_n: string, _t2: string): void {}
  toolEnd(name: string, target: string, ms: number, ok: boolean, brief: string): void {
    this.toolEnds.push({ name, target, ms, ok, brief });
  }
  batchEnd(ops: number, ms: number, peak: number): void {
    this.batchEnds.push({ ops, ms, peak });
  }
  prompt(): void {}
  setBusy(_b: boolean): void {}
  close(): void {}
  handleCancel(): boolean {
    return false;
  }
}

export interface EngineHandle {
  root: string;
  cfg: Config;
  ui: RecorderUI;
  agent: Agent;
  ctxMgr: ContextManager;
  registry: ToolRegistry;
  jobs: JobManager;
  repo: RepoScanner;
  metrics: Metrics;
  scheduler: Scheduler;
  locks: LockManager;
  mockState: { bodies: any[]; count: number };
  closeMock(): Promise<void>;
}

export async function makeEngine(opts: {
  handler: (body: any, state: { bodies: any[]; count: number }) => MockHandlerResult;
  root?: string;
  cfgOverrides?: Partial<Config>;
}): Promise<EngineHandle> {
  const server = createMockServer(opts.handler as any);
  const root = opts.root ?? (await makeTmpProject());
  const loaded = loadConfig(root, {
    endpoint: server.url,
    model: "mock-model",
    requestTimeoutMs: 10_000,
    ...(opts.cfgOverrides ?? {}),
  });
  const cfg = loaded.config;
  const log = createLogger(null, "test");
  const metrics = new Metrics();
  const locks = new LockManager();
  const ui = new RecorderUI();
  const jobs = new JobManager(log, { maxJobs: 16, shell: "/bin/bash" });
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

  return {
    root,
    cfg,
    ui,
    agent,
    ctxMgr,
    registry,
    jobs,
    repo,
    metrics,
    scheduler,
    locks,
    mockState: server.state,
    closeMock: () => server.close(),
  };
}

export { createMockServer };
export type { MockChunk, MockHandlerResult };

/** An engine for one test, cleaned up afterwards. */
export async function withEngine(
  handler: (body: any, state: { bodies: any[]; count: number }) => MockChunk[],
  cfgOverrides: Record<string, unknown> | undefined,
  fn: (h: EngineHandle) => Promise<void>
) {
  const h = await makeEngine({ handler: handler as any, cfgOverrides: cfgOverrides as any });
  try {
    await fn(h);
  } finally {
    h.jobs.disposeAll();
    h.closeMock();
    await rmTree(h.root);
  }
}
