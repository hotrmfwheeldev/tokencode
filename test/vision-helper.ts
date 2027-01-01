import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Agent } from "../src/agent";
import { loadConfig } from "../src/config";
import { ContextManager } from "../src/context";
import { InferenceClient } from "../src/inference/client";
import { JobManager } from "../src/jobs";
import { LockManager } from "../src/locks";
import { createLogger } from "../src/log";
import { Metrics } from "../src/metrics";
import { RepoScanner } from "../src/repo";
import { Scheduler } from "../src/scheduler";
import { CORE_TOOL_DEFS, ToolRegistry } from "../src/tools";
import { WebUI } from "../src/gui";

export async function buildEngine(): Promise<any[]> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-vision-"));
  fs.writeFileSync(path.join(root, "a.png"), Buffer.alloc(32));
  const sent: any[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      sent.push(await req.json());
      const delta = sent.length === 1
        ? { tool_calls: [{ index: 0, id: "c", function: { name: "view_image", arguments: '{"path":"a.png"}' } }] }
        : { content: "ok" };
      return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: sent.length === 1 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
    },
  });
  const cfg = loadConfig(root, { endpoint: `http://localhost:${server.port}/v1/chat/completions`, vision: true }).config;
  const log = createLogger(null, "t"), metrics = new Metrics(), locks = new LockManager(), ui = new WebUI();
  const jobs = new JobManager(log, { maxJobs: 4, shell: cfg.shell });
  const registry = new ToolRegistry(CORE_TOOL_DEFS), repo = new RepoScanner(root, log);
  repo.setInitial(await repo.scan());
  const scheduler = new Scheduler(registry, locks, jobs, ui, metrics, log, 4);
  const agent = new Agent({ cfg, client: new InferenceClient(cfg, log, metrics), registry, scheduler, jobs, locks, metrics, repo, log }, ui);
  await agent.runTurn("look", new ContextManager(cfg, log));
  server.stop(true);
  return sent;
}
