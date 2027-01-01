/**
 * tokencode tests — inference client: streaming, fragmented tool args, fallback
 * parsing, retries, HTTP errors, aborts, think-tag handling.
 */
import { describe, test, expect } from "bun:test";
import { createMockServer, type MockChunk } from "./mock-server";
import { InferenceClient } from "../src/inference/client";
import { assembleToolCalls, extractTextToolCalls } from "../src/inference/toolparse";
import { extractJsonObjects } from "../src/util";
import { loadConfig } from "../src/config";
import { createLogger } from "../src/log";
import { Metrics } from "../src/metrics";
import type { Config } from "../src/types";

function clientFor(endpoint: string, overrides: Partial<Config> = {}): { client: InferenceClient; metrics: Metrics } {
  const loaded = loadConfig("/tmp", { endpoint, model: "mock-model", ...overrides });
  const metrics = new Metrics();
  return { client: new InferenceClient(loaded.config, createLogger(null, "t"), metrics), metrics };
}

describe("streaming inference", () => {
  test("assembles fragmented tool-call arguments across chunks", async () => {
    const server = createMockServer(() => [
      { content: "Let me read that." },
      { tool: { index: 0, id: "call_x", name: "read_file", args: '{"pa' } },
      { tool: { index: 0, args: 'th": "src/in' } },
      { tool: { index: 0, args: 'dex.ts", "offset": 3}' } },
      { finish: "tool_calls" },
    ]);
    try {
      const { client } = clientFor(server.url);
      const res = await client.chat({ messages: [{ role: "user", content: "hi" }] });
      expect(res.content).toBe("Let me read that.");
      expect(res.toolCalls.length).toBe(1);
      expect(res.toolCalls[0].id).toBe("call_x");
      expect(res.toolCalls[0].name).toBe("read_file");
      expect(res.toolCalls[0].args).toBe('{"path": "src/index.ts", "offset": 3}');
      expect(res.finishReason).toBe("tool_calls");
      expect(res.ttftMs).not.toBeNull();
      expect(res.ttftMs!).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });

  test("streams content deltas in order and reports usage", async () => {
    const server = createMockServer(() => [
      { content: "Hello " },
      { content: "from " },
      { content: "the mock." },
      { usage: { prompt_tokens: 111, completion_tokens: 42 } },
      { finish: "stop" },
    ]);
    try {
      const { client, metrics } = clientFor(server.url);
      let seen = "";
      const res = await client.chat({
        messages: [{ role: "user", content: "hi" }],
        onContent: (d) => (seen += d),
      });
      expect(seen).toBe("Hello from the mock.");
      expect(res.content).toBe("Hello from the mock.");
      expect(res.promptTokens).toBe(111);
      expect(res.tokensOut).toBe(42);
      expect(metrics.snapshot().requests).toBe(1);
    } finally {
      await server.close();
    }
  });

  test("multiple parallel tool calls in one response", async () => {
    const server = createMockServer(() => [
      { tool: { index: 0, id: "c1", name: "search_code", args: '{"pattern":"a"}' } },
      { tool: { index: 1, id: "c2", name: "search_code", args: '{"pattern":"b"}' } },
      { tool: { index: 2, id: "c3", name: "read_file", args: '{"path":"x.ts"}' } },
      { finish: "tool_calls" },
    ]);
    try {
      const { client } = clientFor(server.url);
      const res = await client.chat({ messages: [{ role: "user", content: "hi" }] });
      expect(res.toolCalls.map((c) => c.id)).toEqual(["c1", "c2", "c3"]);
      expect(res.toolCalls.every((c) => c.source === "native")).toBe(true);
    } finally {
      await server.close();
    }
  });

  test("fallback <tool_call> text protocol is parsed and stripped", async () => {
    const server = createMockServer(() => [
      {
        content:
          "Reading files now.\n<tool_call>\n{\"name\": \"read_file\", \"arguments\": {\"path\": \"src/a.ts\"}}\n</tool_call>\n<tool_call>\n{\"name\": \"run_shell\", \"arguments\": {\"command\": \"ls\"}}\n</tool_call>",
      },
      { finish: "stop" },
    ]);
    try {
      const { client } = clientFor(server.url, { fallbackToolParse: true });
      const res = await client.chat({ messages: [{ role: "user", content: "hi" }] });
      expect(res.toolCalls.length).toBe(2);
      expect(res.toolCalls[0].source).toBe("fallback");
      expect(res.toolCalls[0].name).toBe("read_file");
      expect(JSON.parse(res.toolCalls[0].args).path).toBe("src/a.ts");
      expect(res.toolCalls[1].name).toBe("run_shell");
      expect(res.content).not.toContain("<tool_call>");
      expect(res.content).toContain("Reading files now.");
    } finally {
      await server.close();
    }
  });

  test("reasoning_content streams separately from content", async () => {
    const server = createMockServer(() => [
      { reasoning: "thinking hard " },
      { reasoning: "about the bug" },
      { content: "Answer." },
      { finish: "stop" },
    ]);
    try {
      const { client } = clientFor(server.url);
      let reasoning = "";
      let content = "";
      const res = await client.chat({
        messages: [{ role: "user", content: "hi" }],
        onContent: (d) => (content += d),
        onReasoning: (d) => (reasoning += d),
      });
      expect(reasoning).toBe("thinking hard about the bug");
      expect(content).toBe("Answer.");
      expect(res.reasoning).toBe("thinking hard about the bug");
      expect(res.content).toBe("Answer.");
    } finally {
      await server.close();
    }
  });

  test("inline <think> tags are routed out of the content stream", async () => {
    const { client } = clientFor("http://localhost:1/v1/chat/completions", { thinkTags: "auto" });
    // unit-level check through the module's splitter via a fake stream:
    const server = createMockServer(() => [
      { content: "<thi" },
      { content: "nk>internal reasoning</thi" },
      { content: "nk>visible answer" },
      { finish: "stop" },
    ]);
    void client;
    try {
      const { client: c2 } = clientFor(server.url);
      let content = "";
      let reasoning = "";
      await c2.chat({
        messages: [{ role: "user", content: "hi" }],
        onContent: (d) => (content += d),
        onReasoning: (d) => (reasoning += d),
      });
      expect(reasoning).toContain("internal reasoning");
      expect(content).toBe("visible answer");
    } finally {
      await server.close();
    }
  });
});

describe("retries and errors", () => {
  test("retries once on HTTP 500 before any token, then succeeds", async () => {
    let calls = 0;
    const server = createMockServer(() => {
      calls++;
      if (calls === 1) return { status: 500, body: "boom" };
      return [{ content: "recovered" }, { finish: "stop" }];
    });
    try {
      const { client, metrics } = clientFor(server.url, { maxRetries: 2 });
      const res = await client.chat({ messages: [{ role: "user", content: "hi" }] });
      expect(res.content).toBe("recovered");
      expect(res.retries).toBe(1);
      expect(server.state.count).toBe(2);
      expect(metrics.snapshot().retries).toBe(1);
    } finally {
      await server.close();
    }
  });

  test("HTTP 400 fails fast without retry", async () => {
    const server = createMockServer(() => ({ status: 400, body: '{"error":"bad request"}' }));
    try {
      const { client } = clientFor(server.url, { maxRetries: 2 });
      let thrown: any = null;
      try {
        await client.chat({ messages: [{ role: "user", content: "hi" }] });
      } catch (e) {
        thrown = e;
      }
      expect(thrown).not.toBeNull();
      expect(thrown.kind).toBe("http");
      expect(thrown.status).toBe(400);
      expect(server.state.count).toBe(1); // no retry
    } finally {
      await server.close();
    }
  });

  test("unreachable endpoint produces a network error with a helpful message", async () => {
    const { client } = clientFor("http://localhost:59999/v1/chat/completions", { maxRetries: 0, requestTimeoutMs: 5000 });
    await expect(client.chat({ messages: [{ role: "user", content: "hi" }] })).rejects.toThrow(/cannot reach|running/);
  });

  test("abort mid-stream raises an aborted error quickly", async () => {
    const server = createMockServer(() => [{ content: "partial" }, { hang: true }]);
    try {
      const { client } = clientFor(server.url);
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 250);
      const t0 = Date.now();
      let thrown: any = null;
      try {
        await client.chat({ messages: [{ role: "user", content: "hi" }], signal: ctrl.signal });
      } catch (e) {
        thrown = e;
      }
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(thrown).not.toBeNull();
      expect(thrown.kind).toBe("aborted");
    } finally {
      await server.close();
    }
  });
});

describe("tool-call parsing units", () => {
  test("assembleToolCalls merges index slots and synthesizes ids", () => {
    const calls = assembleToolCalls([
      { index: 0, id: "a", name: "read_file", argsFragment: '{"path":' },
      { index: 1, id: "b", name: "run_shell" },
      { index: 0, argsFragment: '"x.ts"}' },
      { index: 1, argsFragment: '{"command":"ls"}' },
    ]);
    expect(calls.length).toBe(2);
    expect(calls[0].args).toBe('{"path":"x.ts"}');
    expect(calls[1].args).toBe('{"command":"ls"}');
    expect(calls[1].id).toBe("b");
  });

  test("extractTextToolCalls handles bare JSON object protocol", () => {
    const { calls, content } = extractTextToolCalls('{"name": "edit_file", "arguments": {"path": "a.ts", "content": "x"}}');
    expect(calls.length).toBe(1);
    expect(calls[0].name).toBe("edit_file");
    expect(JSON.parse(calls[0].args).path).toBe("a.ts");
    expect(content).toBe("");
  });

  test("extractTextToolCalls ignores plain prose", () => {
    const { calls, content } = extractTextToolCalls("Just an answer with no tool calls. <tool_call> invalid </tool_call>");
    expect(calls.length).toBe(0);
    expect(content).toContain("Just an answer");
  });

    test("extractTextToolCalls handles fenced JSON tool call", () => {
    const text = '```json\n{\n  "name": "read_file",\n  "arguments": {"path": "/etc/hostname"}\n}\n```';
    const { calls, content } = extractTextToolCalls(text);
    expect(calls.length).toBe(1);
    expect(calls[0].name).toBe("read_file");
    expect(JSON.parse(calls[0].args).path).toBe("/etc/hostname");
    expect(content).not.toContain("```");
  });

  test("extractTextToolCalls handles bare JSON array of tool calls", () => {
    const text = '[{"name": "read_file", "arguments": {"path": "a.ts"}}, {"name": "run_shell", "arguments": {"command": "ls"}}]';
    const { calls, content } = extractTextToolCalls(text);
    expect(calls.length).toBe(2);
    expect(calls[0].name).toBe("read_file");
    expect(calls[1].name).toBe("run_shell");
    expect(content).toBe("");
  });

  test("extractTextToolCalls recovers concatenated JSONL tool-call blobs", () => {
    const text = '{"name": "read_file", "arguments": {"path": "src/hello.py"}}{"name": "read_file", "arguments": {"path": "src/hello.py"}}\n{"name": "search_code", "arguments": {"pattern": "hello"}}\n{"name": "run_shell", "arguments": {"command": "echo hi"}}';
    const { calls } = extractTextToolCalls(text);
    expect(calls.length).toBe(4);
    expect(calls[0].name).toBe("read_file");
    expect(calls[2].name).toBe("search_code");
    expect(calls[3].name).toBe("run_shell");
  });

  test("extractTextToolCalls recovers complete objects from truncated sequences", () => {
    const text = '{"name": "edit_file", "arguments": {"path": "a.ts"}}{"name": "run_shell", "argu';
    const { calls } = extractTextToolCalls(text);
    expect(calls.length).toBe(1);
    expect(calls[0].name).toBe("edit_file");
  });

  test("extractJsonObjects handles nested braces and escaped quotes", () => {
    const objs = extractJsonObjects('x {"name":"run_shell","arguments":{"command":"echo \\"hi\\""}} y {"name":"check_job"}');
    expect(objs.length).toBe(2);
    expect(objs[0].arguments.command).toContain('"hi"');
  });
});

test("the speed shown is that of writing, without the wait before it", async () => {
  const late = createMockServer(() => [{ delayMs: 400 }, { content: "a" }, { delayMs: 50 }, { content: "b" }, { finish: "stop" }]);
  const own = createMockServer(() => [{ content: "a" }, { raw: `data: ${JSON.stringify({ choices: [], timings: { predicted_ms: 1234 } })}\n\n` }, { finish: "stop" }]);
  try {
    expect((await clientFor(late.url).client.chat({ messages: [{ role: "user", content: "x" }] })).genMs).toBeLessThan(300);
    expect((await clientFor(own.url).client.chat({ messages: [{ role: "user", content: "x" }] })).genMs).toBe(1234);
  } finally { await late.close(); await own.close(); }
});
