/** tokencode tests: what happens when the engine fails in the middle of a task. */
import { expect, test } from "bun:test";
import http from "node:http";
import { Agent } from "../src/agent";
import { InferenceClient } from "../src/inference/client";
import { createLogger } from "../src/log";
import { Scheduler } from "../src/scheduler";
import { withEngine } from "./helpers";

type Answer = "break" | "load" | "bad" | string;
/** An engine that gives `answers` one after the other, then the last one again. "break": it dies while it writes. */
async function against(answers: Answer[], run: (x: { agent: Agent; h: any; ask: (text: string, more?: object) => ReturnType<Agent["runTurn"]>; count: () => number; seen: string[] }) => Promise<void>) {
  let n = 0;
  const line = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const server = http.createServer((req, res) => {
    req.resume();
    const a = answers[Math.min(n++, answers.length - 1)]!;
    if (a === "load") return void res.writeHead(503).end('{"error":{"message":"Loading model"}}');
    if (a === "bad") return void res.writeHead(400).end('{"error":{"message":"no such thing"}}');
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (a === "break") return void res.write(line({ content: "Half of a sen" }), () => setTimeout(() => res.destroy(), 20));
    res.end(`${line({ content: a })}${line({}, "stop")}data: [DONE]\n\n`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  await withEngine(() => [], undefined, async (h: any) => {
    const seen: string[] = [], log = createLogger(null, "x");
    Object.assign(h.cfg, { endpoint: `http://127.0.0.1:${(server.address() as any).port}/v1/chat/completions`, maxRetries: 1 });
    const ui: any = new Proxy({}, { get: (_, k) => (["note", "error", "takeBack", "streamDelta"].includes(String(k)) ? (t: string) => void seen.push(`${String(k)}: ${t}`) : () => {}) });
    const agent = new Agent({ cfg: h.cfg, client: new InferenceClient(h.cfg, log, h.metrics), registry: h.registry, scheduler: new Scheduler(h.registry, h.locks, h.jobs, ui, h.metrics, log, 4), jobs: h.jobs, locks: h.locks, metrics: h.metrics, repo: h.repo, log, waits: [5, 5, 5] }, ui);
    await run({ agent, h, seen, count: () => n, ask: (text, more) => agent.runTurn(text, h.ctxMgr, more as any) });
  }).finally(() => { server.closeAllConnections(); server.close(); });
}

test("a step that breaks off is done again, and nothing of it stays in the chat", async () => {
  await against(["break", "break", "The sky is blue."], async ({ ask, h, seen, count }) => {
    let revived = 0;
    const r = await ask("Why is the sky blue?", { revive: async () => void revived++ });
    expect([r.error, r.finalText, count(), revived]).toEqual([undefined, "The sky is blue.", 3, 2]);
    expect(JSON.stringify(h.ctxMgr.messages())).not.toContain("Half of a sen");
    expect(seen.filter((x) => x.startsWith("takeBack: Half of a sen"))).toHaveLength(2);
    expect(seen.find((x) => x.startsWith("note"))).toMatch(/^note: The engine did not finish its answer \(.+\)\. Trying again, 1 of 3\.$/);
  });
});

test("it gives up after three more tries, and never repeats a request that was wrong", async () => {
  await against(["break"], async ({ ask, count }) => {
    expect((await ask("Why is the sky blue?", { revive: async () => { throw new Error("no"); } })).error).toBeTruthy();
    expect(count()).toBe(4);
  });
  await against(["bad"], async ({ ask, count }) => { expect((await ask("Why is the sky blue?")).error).toContain("400"); expect(count()).toBe(1); });
});

test("Stop also works while it waits for the next try", async () => {
  await against(["load"], async ({ ask, agent, seen }) => {
    const at = performance.now(), turn = ask("Why is the sky blue?");
    setTimeout(() => agent.cancel(), 700);
    expect((await turn).cancelled).toBe(true);
    expect(performance.now() - at).toBeLessThan(1500);
    expect(seen.filter((x) => x.startsWith("error") || x.includes("Trying again"))).toEqual([]); // a model that still loads is no error
  });
});
