/**
 * tokencode tests — context compaction: pairing safety, recency, pinned turns.
 */
import { describe, test, expect } from "bun:test";
import { ContextManager } from "../src/context";
import { createLogger } from "../src/log";
import { DEFAULT_CONFIG } from "../src/config";
import type { Config } from "../src/types";

function cfgFor(maxContextTokens: number): Config {
  return { ...DEFAULT_CONFIG, maxContextTokens, compactTrigger: 0.75 };
}

function bigToolOutput(chars: number, seed: string): string {
  let s = `${seed} output start\n`;
  while (s.length < chars) s += `line ${s.length} ${seed} aaaa bbbb cccc dddd eeee ffff\n`;
  return s.slice(0, chars);
}

function buildMultiStepCtx(cfg: Config) {
  const log = createLogger(null, "t");
  const ctx = new ContextManager(cfg, log);
  ctx.setSystem({ role: "system", content: "static system prompt" });
  ctx.setEnv({ role: "system", content: "<env>workspace</env>" });

  ctx.addUser("fix the login bug"); // pinned turn 1

  const toolCallIds: string[] = [];
  // 6 agent steps, each with a fat tool result
  for (let step = 1; step <= 6; step++) {
    ctx.bumpStep();
    const id = `call_${step}`;
    toolCallIds.push(id);
    ctx.addAssistant({
      role: "assistant",
      content: `step ${step} narration `.repeat(30),
      tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: `{"path":"src/f${step}.ts"}` } }],
    });
    ctx.addToolResults([{ call: { id, name: "read_file" }, result: { ok: true, output: bigToolOutput(3000, `step${step}`) } }]);
  }
  return { ctx, toolCallIds };
}

describe("context compaction", () => {
  test("no compaction under budget", () => {
    const { ctx } = buildMultiStepCtx(cfgFor(100_000));
    expect(ctx.maybeCompact()).toBeNull();
    expect(ctx.tokens()).toBeGreaterThan(0);
  });

  test("compaction triggers, shrinks old results, keeps recent steps intact", () => {
    const cfg = cfgFor(1500); // tiny budget forces compaction
    const { ctx, toolCallIds } = buildMultiStepCtx(cfg);
    const before = ctx.tokens();
    const report = ctx.maybeCompact();
    expect(report).not.toBeNull();
    expect(report!.tokensBefore).toBe(before);
    expect(report!.tokensAfter).toBeLessThan(report!.tokensBefore);
    expect(report!.stubbedToolResults).toBeGreaterThan(0);

    const msgs = ctx.all();
    // pairing intact: every tool message follows an assistant message containing its id
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (m.kind === "tool") {
        const prev = msgs[i - 1];
        expect(prev.kind).toBe("assistant");
        expect(prev.msg.tool_calls?.some((tc) => tc.id === m.msg.tool_call_id)).toBe(true);
      }
    }
    // old tool results were stubbed
    const stubbed = msgs.filter((m) => m.kind === "tool" && m.msg.content.startsWith("[compacted]"));
    expect(stubbed.length).toBe(report!.stubbedToolResults);
    // recent steps kept full (not stubbed)
    const recentFull = msgs.filter((m) => m.kind === "tool" && !m.compacted);
    expect(recentFull.length).toBeGreaterThan(0);
    expect(recentFull.at(-1)!.msg.content).toContain("step6");
    // pinned first user message still present verbatim
    expect(msgs.some((m) => m.kind === "user" && m.msg.content === "fix the login bug")).toBe(true);
    // all tool call ids still referenced
    for (const id of toolCallIds) {
      expect(msgs.some((m) => m.msg.tool_calls?.some((tc) => tc.id === id))).toBe(true);
    }
  });

  test("it starts at three quarters of the context, by the engine's count", () => {
    const size = buildMultiStepCtx(cfgFor(1e6)).ctx.tokens(), extra = 2000; // tool descriptions
    for (const [part, short] of [[0.74, false], [0.76, true]] as const) {
      const { ctx } = buildMultiStepCtx({ ...DEFAULT_CONFIG, maxContextTokens: Math.round((size + extra) / part) });
      ctx.measured(size + extra, size);
      expect(ctx.filled()).toBe(size + extra);
      const report = ctx.maybeCompact();
      expect(!!report).toBe(short);
      if (report) expect(report.tokensBefore).toBe(size + extra);
    }
    const { ctx } = buildMultiStepCtx(cfgFor(1500));
    ctx.measured(10, size); // a server that counts only what is new
    expect(ctx.filled()).toBeGreaterThan(size * 0.79);
    while (ctx.maybeCompact());
    expect(ctx.maybeCompact()).toBeNull(); // no note when nothing can go
  });

  test("pass 2 drops oldest groups but never the pinned turn or current turn", () => {
    const cfg = cfgFor(1500);
    const { ctx } = buildMultiStepCtx(cfg);
    // second user turn makes turn 2 "current"
    ctx.addUser("second task");
    ctx.bumpStep();
    const id = "call_second";
    ctx.addAssistant({ role: "assistant", content: "working", tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: "{}" } }] });
    ctx.addToolResults([{ call: { id, name: "read_file" }, result: { ok: true, output: bigToolOutput(6000, "second") } }]);

    const report = ctx.maybeCompact();
    expect(report).not.toBeNull();
    const msgs = ctx.all();
    // pinned first user survives
    expect(msgs.some((m) => m.kind === "user" && m.msg.content === "fix the login bug")).toBe(true);
    // current turn (turn 2) user message survives
    expect(msgs.some((m) => m.kind === "user" && m.msg.content === "second task")).toBe(true);
    // pairing still intact after drops
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (m.kind === "tool") {
        const prev = msgs[i - 1];
        expect(prev.kind).toBe("assistant");
        expect(prev.msg.tool_calls?.some((tc) => tc.id === m.msg.tool_call_id)).toBe(true);
      }
    }
  });

  test("token estimation is monotonic and non-trivial", () => {
    const log = createLogger(null, "t");
    const ctx = new ContextManager(DEFAULT_CONFIG, log);
    ctx.addUser("hello world");
    const t1 = ctx.tokens();
    ctx.addUser("hello world again, this is a much longer message for estimation purposes");
    expect(ctx.tokens()).toBeGreaterThan(t1);
  });

  test("reset keeps system + env only", () => {
    const log = createLogger(null, "t");
    const ctx = new ContextManager(DEFAULT_CONFIG, log);
    ctx.setSystem({ role: "system", content: "sys" });
    ctx.setEnv({ role: "system", content: "env" });
    ctx.addUser("task");
    ctx.addAssistant({ role: "assistant", content: "done" });
    ctx.resetConversation();
    const kinds = ctx.all().map((m) => m.kind);
    expect(kinds).toEqual(["system", "env"]);
  });
});

test("a result that says word for word what stands further up is not read twice", () => {
  const ctx = new ContextManager(cfgFor(100_000), createLogger(null, "t")), file = bigToolOutput(3000, "file"), call = (id: string) => ({ id, name: "read_file" });
  const add = (id: string, output: string) => { ctx.addAssistant({ role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: "{}" } }] }); ctx.addToolResults([{ call: call(id), result: { ok: true, output } }]); return String(ctx.messages().at(-1)!.content); };
  ctx.addUser("look");
  expect(add("a", file)).toBe(file);
  expect(add("b", file)).toMatch(/^Exactly the same as the earlier read_file result further up that begins with "file output start"/);
  expect(add("c", file + "changed")).toBe(file + "changed");
  expect(add("d", "ok")).toBe("ok");
  expect(add("e", "ok")).toBe("ok"); // short ones are not worth it
  ctx.resetConversation();
  ctx.addUser("again");
  expect(add("f", file)).toBe(file); // it is gone from the chat
});
test("a large context is shortened far enough that it is not read again all the time", () => {
  const long = "word ".repeat(4000), run = (max: number) => {
    const ctx = new ContextManager(cfgFor(max), createLogger(null, "t")); let again = 0, fresh = 0;
    ctx.setSystem({ role: "system", content: "s" });
    for (let i = 0; i < 120; i++) {
      ctx.addUser(`task ${i}`); ctx.bumpStep();
      ctx.addAssistant({ role: "assistant", content: long }); fresh += 5000;
      again += ctx.maybeCompact()?.tokensAfter ?? 0;
    }
    return again / fresh;
  };
  expect(run(131072)).toBeLessThan(1);
});
