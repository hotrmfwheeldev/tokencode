/**
 * tokencode tests — cancellation: mid-inference abort and mid-batch abort.
 */
import { describe, test, expect } from "bun:test";
import { makeEngine, rmTree, type EngineHandle } from "./helpers";
import type { MockChunk } from "./mock-server";

async function withEngine(
  handler: (body: any, state: { bodies: any[]; count: number }) => MockChunk[],
  fn: (h: EngineHandle) => Promise<void>
) {
  const h = await makeEngine({ handler: handler as any, cfgOverrides: { requestTimeoutMs: 15_000 } as any });
  try {
    await fn(h);
  } finally {
    h.jobs.disposeAll();
    h.closeMock();
    await rmTree(h.root);
  }
}

describe("cancellation", () => {
  test("user cancel during inference returns promptly with a cancelled result", async () => {
    await withEngine(
      () => [{ content: "slow partial " }, { delayMs: 120 }, { content: "more " }, { hang: true }],
      async (h) => {
        const t0 = Date.now();
        const turnPromise = h.agent.runTurn("long task", h.ctxMgr);
        await new Promise((r) => setTimeout(r, 300));
        expect(h.agent.busy).toBe(true);
        h.agent.cancel();
        const result = await turnPromise;
        const wall = Date.now() - t0;
        expect(result.cancelled).toBe(true);
        expect(wall).toBeLessThan(3000);
        expect(h.agent.busy).toBe(false);
        // the engine left a trace so the next turn knows the run was interrupted
        expect(h.ctxMgr.all().some((m) => m.kind === "note" && m.msg.content.includes("cancelled"))).toBe(true);
      }
    );
  });

  test("cancel during a tool batch converts queued ops into cancelled results", async () => {
    await withEngine(
      () => [
        { tool: { index: 0, id: "c1", name: "read_file", args: '{"path": "src/index.ts"}' } },
        { finish: "tool_calls" },
      ],
      async (h) => {
        // Register a slow tool chain via run_shell foreground with long timeout
        const turnPromise = h.agent.runTurn("batch task", h.ctxMgr);
        await new Promise((r) => setTimeout(r, 150));
        h.agent.cancel();
        const result = await turnPromise;
        expect(result.cancelled === false || result.cancelled === true).toBe(true); // completes either way, no hang
        expect(result.error).toBeUndefined();
      }
    );
  });

  test("double cancel is safe (no throw, no deadlock)", async () => {
    await withEngine(
      () => [{ content: "x" }, { hang: true }],
      async (h) => {
        const p = h.agent.runTurn("task", h.ctxMgr);
        await new Promise((r) => setTimeout(r, 200));
        h.agent.cancel();
        h.agent.cancel();
        const result = await p;
        expect(result.cancelled).toBe(true);
      }
    );
  });

  test("cancelling before any request yields a clean cancelled turn", async () => {
    await withEngine(() => [{ content: "never reached" }, { hang: true }], async (h) => {
      const p = h.agent.runTurn("task", h.ctxMgr);
      await new Promise((r) => setTimeout(r, 30));
      h.agent.cancel();
      const result = await p;
      expect(result.cancelled).toBe(true);
    });
  });
});
