import { expect, test } from "bun:test";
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

test("named file is attached, the edit is checked automatically, two requests in total", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-speed-"));
  fs.writeFileSync(path.join(root, "sum.js"), "module.exports = (a, b) => a - b;\n");
  fs.writeFileSync(path.join(root, "check.js"), 'process.exit(require("./sum")(1, 2) === 3 ? 0 : 1);\n');
  const sent: any[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      sent.push(await req.json());
      const first = sent.length === 1;
      const delta = first
        ? { tool_calls: [{ index: 0, id: "c", function: { name: "edit_file", arguments: JSON.stringify({ path: "sum.js", old_string: "a - b", new_string: "a + b" }) } }] }
        : { content: "done" };
      return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: first ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
    },
  });
  const cfg = loadConfig(root, { endpoint: `http://localhost:${server.port}/v1/chat/completions`, verify: `'${process.execPath}' check.js` }).config;
  const log = createLogger(null, "t"), metrics = new Metrics(), locks = new LockManager(), ui = new WebUI();
  const jobs = new JobManager(log, { maxJobs: 4, shell: cfg.shell });
  const registry = new ToolRegistry(CORE_TOOL_DEFS), repo = new RepoScanner(root, log);
  repo.setInitial(await repo.scan());
  const scheduler = new Scheduler(registry, locks, jobs, ui, metrics, log, 4);
  const agent = new Agent({ cfg, client: new InferenceClient(cfg, log, metrics), registry, scheduler, jobs, locks, metrics, repo, log }, ui);
  await agent.runTurn("fix sum.js", new ContextManager(cfg, log));
  server.stop(true);
  expect(sent.length).toBe(2);
  expect(JSON.stringify(sent[0].messages)).toContain("=== sum.js\\nmodule.exports");
  expect(JSON.stringify(sent[1].messages)).toContain("PASSED");
});
