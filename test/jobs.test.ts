/**
 * tokencode tests — background jobs end-to-end through the tool surface.
 */
import { describe, test, expect } from "bun:test";
import { makeEngine, rmTree, type EngineHandle } from "./helpers";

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

describe("background jobs", () => {
  test("spawn returns immediately; output retrievable later", async () => {
    await withEngine(async (h) => {
      const ctx = {
        root: h.root,
        cfg: h.cfg,
        jobs: h.jobs,
        locks: h.locks,
        metrics: h.metrics,
        log: { event() {}, error() {}, close() {} },
        signal: new AbortController().signal,
        markRepoDirty: () => h.repo.markDirty(),
      };
      const t0 = Date.now();
      const res = await h.registry.get("run_shell")!.run({ command: "sleep 0.4 && echo long-op-finished", background: true }, ctx);
      const spawnMs = Date.now() - t0;
      expect(res.ok).toBe(true);
      expect(spawnMs).toBeLessThan(150); // returns immediately
      const jobId = (res.meta as any).jobId;
      expect(jobId).toMatch(/^j\d+$/);
      expect(res.output).toContain("job_id");
      expect(res.output).toContain("check_job");

      // while it runs, we can do other work
      const other = await h.registry.get("run_shell")!.run({ command: "echo quick-step" }, ctx);
      expect(other.output).toContain("quick-step");

      const check = await h.registry.get("check_job")!.run({ job_id: jobId, wait_ms: 8000 }, ctx);
      expect(check.ok).toBe(true);
      expect(check.output).toContain("long-op-finished");
      expect(check.output).toContain("exit 0");
    });
  });

  test("failed background job reports failure honestly", async () => {
    await withEngine(async (h) => {
      const res = await h.registry.get("run_shell")!.run({ command: "echo oops >&2; exit 7", background: true }, {
        root: h.root,
        cfg: h.cfg,
        jobs: h.jobs,
        locks: h.locks,
        metrics: h.metrics,
        log: { event() {}, error() {}, close() {} },
        signal: new AbortController().signal,
        markRepoDirty: () => h.repo.markDirty(),
      });
      const jobId = (res.meta as any).jobId;
      const check = await h.registry.get("check_job")!.run({ job_id: jobId, wait_ms: 5000 }, {
        root: h.root,
        cfg: h.cfg,
        jobs: h.jobs,
        locks: h.locks,
        metrics: h.metrics,
        log: { event() {}, error() {}, close() {} },
        signal: new AbortController().signal,
        markRepoDirty: () => h.repo.markDirty(),
      });
      expect(check.output).toContain("failed");
      expect(check.output).toContain("exit 7");
      expect(check.output).toContain("oops");
    });
  });

  test("dev-server style job stays running and can be killed", async () => {
    await withEngine(async (h) => {
      const ctx = {
        root: h.root,
        cfg: h.cfg,
        jobs: h.jobs,
        locks: h.locks,
        metrics: h.metrics,
        log: { event() {}, error() {}, close() {} },
        signal: new AbortController().signal,
        markRepoDirty: () => h.repo.markDirty(),
      };
      const res = await h.registry.get("run_shell")!.run({ command: "sleep 30", background: true }, ctx);
      const jobId = (res.meta as any).jobId;
      const soon = await h.registry.get("check_job")!.run({ job_id: jobId, wait_ms: 300 }, ctx);
      expect(soon.output).toContain("still running");

      expect(h.jobs.kill(jobId)).toBe(true);
      const { job } = await h.jobs.wait(jobId, 5000);
      expect(job.status).toBe("killed");
    });
  });

  test("completion notification reaches the UI queue", async () => {
    await withEngine(async (h) => {
      let notified: string | undefined = undefined;
      // re-register the onDone hook through the manager's public surface
      (h.jobs as any).onDone = (_job: unknown, note: string) => {
        notified = note;
      };
      const view = h.jobs.spawn("echo notify-me", "/tmp", { source: "test" });
      await h.jobs.wait(view.id, 5000);
      await new Promise((r) => setTimeout(r, 50));
      expect(notified!).toContain("notify-me");
      expect(notified!).toContain("done");
    });
  });
});
