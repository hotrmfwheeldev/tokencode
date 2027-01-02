/**
 * tokencode tests — full agent loop against the mock server: batching,
 * auto-continuation, wave ordering, error recovery, max steps.
 */
import { describe, test, expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeEngine, rmTree, type EngineHandle, makeTmpProject, withEngine } from "./helpers";
import type { MockChunk } from "./mock-server";

function scenario(): (body: any, state: { bodies: any[]; count: number }) => MockChunk[] {
  return (_body, state) => {
    const n = state.count;
    if (n === 1) {
      // Step 1: batched reads in ONE response (2 parallel reads)
      return [
        { content: "Inspecting files.\n" },
        { tool: { index: 0, id: "c_read1", name: "read_file", args: '{"path": "src/index.ts"}' } },
        { tool: { index: 1, id: "c_read2", name: "read_file", args: '{"path": "src/util.ts"}' } },
        { finish: "tool_calls" },
      ];
    }
    if (n === 2) {
      // Step 2: write + shell verification (shell must observe the write)
      return [
        { content: "Writing and verifying.\n" },
        { tool: { index: 0, id: "c_edit", name: "edit_file", args: JSON.stringify({ path: "src/feature.ts", content: "export const feature = 42;\n" }) } },
        { tool: { index: 1, id: "c_shell", name: "run_shell", args: JSON.stringify({ command: "cat src/feature.ts" }) } },
        { finish: "tool_calls" },
      ];
    }
    return [
      { content: "Done. Created src/feature.ts with feature = 42 and verified it via shell (exit 0)." },
      { usage: { prompt_tokens: 1234, completion_tokens: 30 } },
      { finish: "stop" },
    ];
  };
}

describe("agent loop", () => {
  test("a chat without tools is shortened at three quarters, right after the reply", async () => {
    const count = (body: any) => 1500 + Math.round(JSON.stringify(body.messages).length / 3);
    const answer = (body: any): MockChunk[] => [{ content: "An answer. ".repeat(300) }, { usage: { prompt_tokens: count(body), completion_tokens: 900 } }, { finish: "stop" }];
    await withEngine(answer, { maxContextTokens: 16384 }, async (h) => {
      const short: number[] = [];
      for (let i = 1; i <= 12; i++) {
        const r = await h.agent.runTurn(`Question ${i}: ${"why is the sky blue? ".repeat(150)}`, h.ctxMgr);
        expect(r.error).toBeUndefined();
        if (r.shortened) short.push(i);
        expect(h.ctxMgr.filled()).toBeLessThanOrEqual(16384 * 0.75);
      }
      expect(short.length).toBeGreaterThan(0);
      expect(short[0]).toBeGreaterThan(3);
      const said = h.ctxMgr.messages().map((m) => m.content);
      expect(said.some((c) => c.startsWith("Question 1:"))).toBe(true);
      expect(said.some((c) => c.startsWith("Question 12:"))).toBe(true);
    });
  });

  test("after files changed, a turn only adds to what the engine has read", async () => {
    const sent: string[] = [];
    const write = (body: any, n: number): MockChunk[] => {
      sent.push(body.messages.map((m: any) => JSON.stringify(m)).join("\n"));
      return n % 2 ? [{ tool: { index: 0, id: `w${n}`, name: "edit_file", args: JSON.stringify({ path: `src/part${n}.ts`, content: `export const part = ${n};\n` }) } }, { finish: "tool_calls" }] : [{ content: `Done ${n}.` }, { finish: "stop" }];
    };
    await withEngine((body: any, st) => write(body, st.count), undefined, async (h) => {
      for (const text of ["make a game", "add a car", "add a horn"]) await h.agent.runTurn(text, h.ctxMgr);
      expect(sent).toHaveLength(6);
      for (let i = 1; i < sent.length; i++) expect(sent[i]!.startsWith(sent[i - 1]!)).toBe(true);
      expect(sent[2]).toContain("new files: src/part1.ts");
      // the same chat, opened again later
      const saved = JSON.parse(JSON.stringify(h.ctxMgr.snapshot()));
      h.ctxMgr.setEnv({ role: "system", content: "<env>\ntoday: 2030-01-01\n</env>" });
      h.ctxMgr.resetConversation();
      expect(JSON.stringify(h.ctxMgr.messages())).toContain("2030-01-01"); // a new chat knows the project as it is
      h.ctxMgr.restore(saved);
      await h.agent.runTurn("add a radio", h.ctxMgr);
      expect(sent[6]!.startsWith(sent[5]!)).toBe(true);
    });
  });

  test("a chat from a model with a larger context is shortened before the next message", async () => {
    const sizes: number[] = [];
    await withEngine((body: any) => { sizes.push(JSON.stringify(body.messages).length); return [{ content: "Fine. ".repeat(400) }, { finish: "stop" }]; }, { maxContextTokens: 200_000 }, async (h) => {
      for (let i = 1; i <= 8; i++) await h.agent.runTurn(`Question ${i}: ${"what about this? ".repeat(200)}`, h.ctxMgr);
      h.cfg.maxContextTokens = 8192;
      await h.agent.runTurn("And now?", h.ctxMgr);
      expect(sizes.at(-1)!).toBeLessThan(sizes.at(-2)! * 0.7);
    });
  });

  test("completes a full task with batched reads, write+shell wave, and honest summary", async () => {
    await withEngine(scenario(), undefined, async (h) => {
      const result = await h.agent.runTurn("add a feature module", h.ctxMgr);
      expect(result.cancelled).toBe(false);
      expect(result.error).toBeUndefined();
      expect(result.steps).toBe(3);
      expect(result.toolOps).toBe(4); // 2 reads + edit + shell
      expect(result.finalText).toContain("Done");

      // file actually created
      expect(fs.readFileSync(path.join(h.root, "src/feature.ts"), "utf8")).toContain("feature = 42");

      // wave ordering: shell result (tool msg for c_shell) contains the edited content
      const toolMsgs = h.ctxMgr.all().filter((m) => m.kind === "tool");
      const shellMsg = toolMsgs.find((m) => m.msg.tool_call_id === "c_shell");
      expect(shellMsg).toBeDefined();
      expect(shellMsg!.msg.content).toContain("feature = 42");

      // every tool result pairs with its nearest preceding assistant tool_call
      // (batched calls produce several consecutive tool messages under ONE
      // assistant message — the standard OpenAI shape)
      const msgsAll = h.ctxMgr.all();
      for (let i = 0; i < msgsAll.length; i++) {
        const m = msgsAll[i];
        if (m.kind === "tool") {
          let j = i - 1;
          while (j >= 0 && msgsAll[j].kind !== "assistant") j--;
          expect(j).toBeGreaterThanOrEqual(0);
          const prev = msgsAll[j];
          expect(prev.msg.tool_calls?.some((tc) => tc.id === m.msg.tool_call_id), `pairing at ${i} for ${m.msg.tool_call_id}`).toBe(true);
        }
      }

      // metrics
      const snap = h.metrics.snapshot();
      expect(snap.requests).toBe(3);
      expect(snap.toolOps).toBe(4);
      expect(snap.peakConcurrency).toBeGreaterThanOrEqual(2); // reads ran in parallel
      expect(snap.promptTokensLast).toBe(1234);

      // mock server saw tool results appended in request 2's messages
      const secondBody = h.mockState.bodies[1];
      const roles = secondBody.messages.map((m: any) => m.role);
      expect(roles.filter((r: string) => r === "tool").length).toBe(2);
    });
  });

  test("malformed tool arguments recover without crashing the loop", async () => {
    const handler = (_body: any, state: { count: number }): MockChunk[] => {
      if (state.count === 1) {
        return [
          { tool: { index: 0, id: "bad", name: "read_file", args: '{"path": broken' } },
          { tool: { index: 1, id: "good", name: "read_file", args: '{"path": "src/index.ts"}' } },
          { finish: "tool_calls" },
        ];
      }
      return [{ content: "Recovered and answered." }, { finish: "stop" }];
    };
    await withEngine(handler, undefined, async (h) => {
      const result = await h.agent.runTurn("do a thing", h.ctxMgr);
      expect(result.error).toBeUndefined();
      expect(result.steps).toBe(2);
      expect(result.finalText).toContain("Recovered");
      const toolMsgs = h.ctxMgr.all().filter((m) => m.kind === "tool");
      const badMsg = toolMsgs.find((m) => m.msg.tool_call_id === "bad");
      expect(badMsg!.msg.content).toContain("ERROR");
      expect(badMsg!.msg.content).toContain("invalid JSON arguments");
    });
  });

  const call = (n: number, name: string, args: object): MockChunk[] => [{ tool: { index: 0, id: `c${n}`, name, args: JSON.stringify(args) } }, { finish: "tool_calls" }];
  const sumUp = [{ content: "Two files are done, the third is open." }, { finish: "stop" }] as MockChunk[];

  test("a task goes on for as long as it changes something new", async () => {
    await withEngine((_b: any, s: { count: number }) => (s.count <= 30 ? call(s.count, "edit_file", { path: `src/f${s.count}.ts`, content: `export const n = ${s.count};\n` }) : sumUp), { maxSteps: 4 }, async (h) => {
      const r = await h.agent.runTurn("make thirty files", h.ctxMgr);
      expect([r.steps, r.truncated, r.finalText]).toEqual([31, false, "Two files are done, the third is open."]);
    });
  });

  test("a task without anything new ends with what was done, not in the middle", async () => {
    const reads = (_b: any, s: { count: number }) => call(s.count, "read_file", { path: "src/index.ts", offset: s.count });
    const toAndFro = (_b: any, s: { count: number }) => call(s.count, "edit_file", { path: "src/x.ts", content: `// ${s.count % 2}\n` });
    const same = () => call(1, "read_file", { path: "src/index.ts" });
    for (const [what, steps] of [[reads, 5], [toAndFro, 7], [same, 4]] as const) {
      await withEngine((b: any, s: { count: number }) => (b.tool_choice === "none" ? sumUp : what(b, s)), { maxSteps: 4 }, async (h) => {
        const r = await h.agent.runTurn("endless task", h.ctxMgr);
        expect([r.steps, r.truncated, r.finalText, r.error]).toEqual([steps, true, "Two files are done, the third is open.", undefined]);
        expect(h.ctxMgr.all().some((m) => m.kind === "note" && m.msg.content.includes("Do not call any more tools"))).toBe(true);
        expect(h.mockState.bodies.at(-1).tools).toEqual(h.mockState.bodies[0].tools); // or the engine reads the whole chat again
      });
    }
    // a model that calls tools all the same cannot go on either
    await withEngine(reads, { maxSteps: 4 }, async (h) => expect((await h.agent.runTurn("endless task", h.ctxMgr)).steps).toBe(5));
  });

  test("fallback text tool calls drive the loop when the API returns none", async () => {
    const handler = (_body: any, state: { count: number }): MockChunk[] => {
      if (state.count === 1) {
        return [
          {
            content:
              "Checking.\n<tool_call>\n{\"name\": \"run_shell\", \"arguments\": {\"command\": \"echo fallback-ok\"}}\n</tool_call>",
          },
          { finish: "stop" },
        ];
      }
      return [{ content: "All done via fallback protocol." }, { finish: "stop" }];
    };
    await withEngine(handler, undefined, async (h) => {
      const result = await h.agent.runTurn("use fallback", h.ctxMgr);
      expect(result.steps).toBe(2);
      expect(result.toolOps).toBe(1);
      const toolMsgs = h.ctxMgr.all().filter((m) => m.kind === "tool");
      expect(toolMsgs[0].msg.content).toContain("fallback-ok");
      // the assistant message records the tool_call for API validity
      const assistant = h.ctxMgr.all().filter((m) => m.kind === "assistant");
      expect(assistant[0].msg.tool_calls?.length).toBe(1);
    });
  });

  test("second turn keeps system+env prefix and appends (KV-cache friendly shape)", async () => {
    await withEngine(scenario(), undefined, async (h) => {
      await h.agent.runTurn("task one", h.ctxMgr);
      const msgsAfterTurn1 = h.ctxMgr.messages().length;
      h.repo.markDirty();
      // repo map unchanged (same files) → env message stays identical
      await h.agent.runTurn("task two", h.ctxMgr);
      const msgs = h.ctxMgr.messages();
      expect(msgs.length).toBeGreaterThan(msgsAfterTurn1);
      expect(msgs[0].role).toBe("system");
      expect(msgs[1].role).toBe("system");
      expect(msgs[1].content).toContain("<repo_map>");
      // prefix from turn 1 unchanged
      expect(msgs[2].content).toBe("task one");
    });
  });
});

test("a call that the reply only shows as text is asked for again, and made", async () => {
  const shown = (args: object) => "I will write it:\n\n```json\n" + JSON.stringify({ name: "edit_file", arguments: args }, null, 2) + "\n```", sent: any[] = [];
  await withEngine((body: any, st) => {
    sent.push(body);
    return [[{ content: shown({ path: "a.txt", content: "hello" }) }, { finish: "stop" }], [{ content: shown({ path: "a.txt", content: "hello" }) }, { finish: "stop" }], [{ content: "Written." }, { finish: "stop" }]][st.count - 1]!;
  }, undefined, async (h) => {
    const r = await h.agent.runTurn("write hello into a.txt", h.ctxMgr);
    expect(sent[1].messages.at(-1).content).toContain("only shows the call");
    expect(sent[1].tool_choice).toBe("required");
    expect(fs.readFileSync(path.join(h.root, "a.txt"), "utf8")).toContain("hello");
    expect(r.finalText).toBe("Written.");
  });
});

test("a check that the model ran is run again by itself, and the task only ends once it passes", async () => {
  const call = (id: string, name: string, args: object) => [{ tool: { index: 0, id, name, args: JSON.stringify(args) } }, { finish: "tool_calls" }], sent: any[] = [];
  const file = "export const sum = (a, b) => a + b;\n", checks = "import { sum } from './sum.js';\nif (sum(1, 2) !== 3) { console.log('1 failed'); process.exit(1); }\nconsole.log('1 passed');\n";
  await withEngine((body: any, st) => {
    sent.push(body);
    return [
      call("a", "edit_file", { path: "lib/sum.js", content: file }), call("b", "edit_file", { path: "lib/sum.test.js", content: checks }), call("c", "run_shell", { command: "bun lib/sum.test.js" }),
      call("d", "edit_file", { path: "lib/sum.js", content: file.replace("+", "-") }), [{ content: "All done." }, { finish: "stop" }],
      call("e", "edit_file", { path: "lib/sum.js", content: file }), [{ content: "Done, sum adds again." }, { finish: "stop" }],
    ][st.count - 1]!;
  }, undefined, async (h) => {
    const r = await h.agent.runTurn("write sum", h.ctxMgr);
    expect(sent).toHaveLength(7); // no request for the checks themselves
    expect(sent[5].messages.at(-1).content).toContain("`bun lib/sum.test.js` passed before and fails now");
    expect(sent[5].messages.at(-1).content).toContain("1 failed");
    expect(r.finalText).toBe("Done, sum adds again.");
  });
});
