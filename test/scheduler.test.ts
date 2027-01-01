/**
 * tokencode tests — dependency-aware parallel scheduling.
 */
import { describe, test, expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeEngine, rmTree, type EngineHandle } from "./helpers";
import { Scheduler } from "../src/scheduler";
import type { ToolRegistry } from "../src/tools";
import type { ToolCall, ToolContext, ToolDef } from "../src/types";

function call(id: string, name: string, args: any): ToolCall {
  return { id, name, args: JSON.stringify(args), source: "native" };
}

function probe(registry: ToolRegistry, name: string, delayMs: number, kind: ToolDef["kind"] = "read") {
  registry.add({
    name,
    description: "test probe",
    kind,
    parameters: { type: "object", properties: { path: { type: "string" } } },
    paths(args: any) {
      return [args.path];
    },
    async run(args: any) {
      await new Promise((r) => setTimeout(r, delayMs));
      return { ok: true, output: `${name}:${args.path}` };
    },
  });
}

async function withEngine(fn: (h: EngineHandle) => Promise<void>) {
  const h = await makeEngine({ handler: () => [{ content: "ok" }] });
  try {
    await fn(h);
  } finally {
    h.jobs.disposeAll();
    h.closeMock();
    await rmTree(h.root);
  }
}

function ctxFor(h: EngineHandle, signal?: AbortSignal): ToolContext {
  return {
    root: h.root,
    cfg: h.cfg,
    jobs: h.jobs,
    locks: h.locks,
    metrics: h.metrics,
    log: { event() {}, error() {}, close() {} },
    signal: signal ?? new AbortController().signal,
    markRepoDirty: () => h.repo.markDirty(),
  };
}

describe("scheduler", () => {
  test("runs independent calls in parallel and preserves result order", async () => {
    await withEngine(async (h) => {
      probe(h.registry, "probe", 120);
      const calls = [
        call("c1", "probe", { path: "a.txt" }),
        call("c2", "probe", { path: "b.txt" }),
        call("c3", "probe", { path: "c.txt" }),
        call("c4", "probe", { path: "d.txt" }),
        call("c5", "probe", { path: "e.txt" }),
      ];
      const t0 = Date.now();
      const results = await h.scheduler.execute(calls, ctxFor(h));
      const wall = Date.now() - t0;
      expect(results.length).toBe(5);
      // serial would be ~600ms; parallel 5× with concurrency 8 ≈ ~120ms
      expect(wall).toBeLessThan(400);
      // order preserved
      expect(results.map((r) => r.call.id)).toEqual(["c1", "c2", "c3", "c4", "c5"]);
      expect(results[0].result.output).toBe("probe:a.txt");
      expect(results[4].result.output).toBe("probe:e.txt");
      // peak concurrency > 1 observed
      expect(h.ui.batchEnds[0].peak).toBeGreaterThan(1);
    });
  });

  test("same-path calls serialize in emission order", async () => {
    await withEngine(async (h) => {
      const order: string[] = [];
      h.registry.add({
        name: "sequenced",
        description: "",
        kind: "read",
        parameters: { type: "object", properties: { path: { type: "string" }, tag: { type: "string" } } },
        paths(args) {
          return [args.path];
        },
        async run(args: any) {
          await new Promise((r) => setTimeout(r, 30));
          order.push(args.tag);
          return { ok: true, output: args.tag };
        },
      });
      const calls = [
        call("c1", "sequenced", { path: "same.txt", tag: "first" }),
        call("c2", "sequenced", { path: "same.txt", tag: "second" }),
        call("c3", "sequenced", { path: "same.txt", tag: "third" }),
        call("c4", "sequenced", { path: "other.txt", tag: "free" }),
      ];
      const t0 = Date.now();
      const results = await h.scheduler.execute(calls, ctxFor(h));
      const wall = Date.now() - t0;
      // same-path tags must appear in emission order; "free" (other path) may interleave
      const samePathOrder = order.filter((t) => t !== "free");
      expect(samePathOrder).toEqual(["first", "second", "third"]);
      expect(order).toContain("free");
      expect(wall).toBeLessThan(300);
      expect(results.map((r) => r.call.id)).toEqual(["c1", "c2", "c3", "c4"]);
    });
  });

  test("shell wave runs after file writes (edit lands before shell reads it)", async () => {
    await withEngine(async (h) => {
      fs.writeFileSync(path.join(h.root, "target.txt"), "before\n");
      const ctx = ctxFor(h);
      const calls = [
        call("c1", "edit_file", { path: "target.txt", old_string: "before", new_string: "after-edit" }),
        call("c2", "run_shell", { command: "cat target.txt" }),
      ];
      const results = await h.scheduler.execute(calls, ctx);
      expect(results[0].result.ok).toBe(true);
      expect(results[1].result.output).toContain("after-edit"); // shell saw the edit
    });
  });

  test("check_job referencing a batch-local shell waits for wave B", async () => {
    await withEngine(async (h) => {
      const ctx = ctxFor(h);
      const calls = [
        call("c1", "run_shell", { command: "echo wave-b-output", background: true }),
        call("c2", "check_job", { job_id: "j1", wait_ms: 5000 }),
      ];
      const results = await h.scheduler.execute(calls, ctx);
      expect(results[1].result.output).toContain("wave-b-output");
      expect(results[1].result.output).toContain("done");
    });
  });

  test("malformed arguments produce error results without blocking valid calls", async () => {
    await withEngine(async (h) => {
      probe(h.registry, "probe", 10);
      const calls: ToolCall[] = [
        { id: "bad1", name: "probe", args: "{not valid json", source: "native" },
        { id: "bad2", name: "does_not_exist", args: "{}", source: "native" },
        call("good", "probe", { path: "ok.txt" }),
      ];
      const results = await h.scheduler.execute(calls, ctxFor(h));
      expect(results.length).toBe(3);
      expect(results[0].result.ok).toBe(false);
      expect(results[0].result.output).toContain("invalid JSON arguments");
      expect(results[1].result.ok).toBe(false);
      expect(results[1].result.output).toContain("unknown tool");
      expect(results[2].result.ok).toBe(true);
      expect(results[2].result.output).toBe("probe:ok.txt");
    });
  });

  test("cancellation marks queued calls as cancelled", async () => {
    await withEngine(async (h) => {
      h.registry.add({
        name: "slow",
        description: "",
        kind: "read",
        parameters: { type: "object", properties: { path: { type: "string" } } },
        paths: (args) => [args.path],
        async run() {
          await new Promise((r) => setTimeout(r, 250));
          return { ok: true, output: "slow-done" };
        },
      });
      // re-schedule with concurrency 2 so calls 3+4 are still queued when we abort
      const sched = new Scheduler(h.registry, h.locks, h.jobs, h.ui, h.metrics, { event() {}, error() {}, close() {} }, 2);
      const ctrl = new AbortController();
      const calls = [call("c1", "slow", { path: "a" }), call("c2", "slow", { path: "b" }), call("c3", "slow", { path: "c" }), call("c4", "slow", { path: "d" })];
      setTimeout(() => ctrl.abort(), 60);
      const results = await sched.execute(calls, ctxFor(h, ctrl.signal));
      expect(results.length).toBe(4);
      const cancelled = results.filter((r) => r.result.output.includes("cancelled"));
      expect(cancelled.length).toBeGreaterThan(0);
    });
  });

  test("concurrency limit is respected", async () => {
    await withEngine(async (h) => {
      let running = 0;
      let peak = 0;
      h.registry.add({
        name: "metered",
        description: "",
        kind: "read",
        parameters: { type: "object", properties: { path: { type: "string" } } },
        paths: (args) => [args.path],
        async run() {
          running++;
          peak = Math.max(peak, running);
          await new Promise((r) => setTimeout(r, 40));
          running--;
          return { ok: true, output: "m" };
        },
      });
      const calls = Array.from({ length: 12 }, (_, i) => call(`c${i}`, "metered", { path: `p${i}` }));
      await h.scheduler.execute(calls, ctxFor(h));
      // engine concurrency default is 8
      expect(peak).toBeLessThanOrEqual(8);
      expect(peak).toBeGreaterThan(1);
    });
  });
});
