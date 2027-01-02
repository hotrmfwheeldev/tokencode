import { expect, test } from "bun:test";
import { Agent, doing, writingCall } from "../src/agent";
import { WebUI } from "../src/gui";
import { InferenceClient } from "../src/inference/client";
import { createLogger } from "../src/log";
import { Scheduler } from "../src/scheduler";
import { makeEngine } from "./helpers";

test("says what is being written before the call is complete", () => {
  expect(writingCall("edit_file", '{"path":"src/a.ts","old_string":"x","new_string":"a\\nb\\nc')).toBe("Writing changes to src/a.ts, 3 lines");
  expect(writingCall("run_shell", '{"command":"bun test \\"a b\\"')).toBe('Writing a command: bun test "a b"');
  expect(writingCall("search_code", "{")).toBe("Writing a search");
  expect(doing("run_shell", "bun test")).toBe("Running bun test");
});

test("reading, thinking, writing and tools are reported, and the server reads ahead", async () => {
  let n = 0;
  const h: any = await makeEngine({ handler: (() => {
    n++;
    const read = { raw: `data: ${JSON.stringify({ choices: [{ delta: {} }], prompt_progress: { total: 2000, cache: 0, processed: 500, time_ms: 9 } })}\n\n` };
    if (n === 1) return [read, { content: "." }, { finish: "length" }];
    if (n === 2) return [read, { reasoning: "hm" }, { tool: { index: 0, id: "a", name: "run_shell", args: '{"command":"echo hi"}' } }, { finish: "tool_calls" }];
    return [{ content: "Done." }, { finish: "stop" }];
  }) as any });
  const ui = new WebUI(), seen: string[] = [], log = createLogger(null, "x"), client = new InferenceClient(h.cfg, log, h.metrics);
  ui.subscribe((l) => { const e = JSON.parse(l); if (e.type === "now") seen.push(e.text); });
  const agent = new Agent({ cfg: h.cfg, client, registry: h.registry, scheduler: new Scheduler(h.registry, h.locks, h.jobs, ui, h.metrics, log, 4), jobs: h.jobs, locks: h.locks, metrics: h.metrics, repo: h.repo, log }, ui);
  const before = h.ctxMgr.messages().length;
  await agent.warm(h.ctxMgr, new AbortController().signal);
  expect(h.ctxMgr.messages().length).toBe(before); // the chat itself is untouched
  expect(seen[0]).toBe("Reading ahead while you type, 500 of 2,000 tokens");
  expect(seen.at(-1)).toBe("");
  const bodies = h.mockState.bodies;
  expect(bodies[0]).toMatchObject({ max_tokens: 1, return_progress: true });
  await agent.runTurn("go", h.ctxMgr);
  const shared = bodies[0].messages.length - 1; // all but the dummy message
  expect(shared).toBeGreaterThan(0);
  expect(bodies[1].messages.slice(0, shared)).toEqual(bodies[0].messages.slice(0, shared)); // or the head start is lost
  expect(bodies[1].tools).toEqual(bodies[0].tools);
  await Bun.sleep(200);
  for (const t of ["Reading the conversation", "Thinking", "Writing a command: echo hi", "Running echo hi", "Planning the next step"]) expect(seen).toContain(t);

  h.cfg.endpoint = "https://example.com/v1/chat/completions"; // another computer, perhaps paid by the token
  const asked = bodies.length;
  await agent.warm(h.ctxMgr, new AbortController().signal);
  expect(bodies.length).toBe(asked);
  let late = ""; // a page that connects later gets the latest state, which is not part of the chat
  ui.now("Thinking"); ui.subscribe((l) => (late = l));
  expect(JSON.parse(late)).toEqual({ type: "now", text: "Thinking" });
  expect(ui.transcript().some((l) => l.includes('"now"'))).toBe(false);
});
