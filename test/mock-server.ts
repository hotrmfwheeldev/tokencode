/**
 * tokencode — mock inference server for tests, the bench and the selftest.
 *
 * Serves OpenAI-style streaming chat-completions from a scripted scenario.
 * No model required. Run standalone with:
 *   bun run test/mock-server.ts --serve --port 8099
 */
export type MockChunk =
  | { content?: string; reasoning?: string }
  | { tool?: { index?: number; id?: string; name?: string; args?: string } }
  | { finish?: string }
  | { usage?: { prompt_tokens?: number; completion_tokens?: number } }
  | { raw?: string }
  | { delayMs?: number }
  | { hang?: true };

export interface MockState {
  bodies: any[];
  count: number;
}

export type MockHandlerResult = MockChunk[] | { status: number; body?: string };

export interface MockServer {
  url: string;
  state: MockState;
  close(): Promise<void>;
  port: number;
}

let chunkId = 0;

export function createMockServer(handler: (body: any, state: MockState) => MockHandlerResult): MockServer {
  const state: MockState = { bodies: [], count: 0 };

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (!url.pathname.endsWith("/chat/completions")) {
        if (url.pathname.endsWith("/models")) {
          return Response.json({ object: "list", data: [{ id: "mock-model" }] });
        }
        return new Response("not found", { status: 404 });
      }
      if (req.method !== "POST") return new Response("method not allowed", { status: 405 });

      let body: any;
      try {
        body = await req.json();
      } catch {
        body = null;
      }
      state.bodies.push(body);
      state.count += 1;

      const result = handler(body, state);
      if (!Array.isArray(result)) {
        return new Response(result.body ?? "mock error", { status: result.status });
      }
      return sseResponse(result);
    },
  });

  return {
    url: `http://localhost:${server.port}/v1/chat/completions`,
    port: server.port as number,
    state,
    close: () =>
      new Promise<void>((resolve) => {
        server.stop(true);
        resolve();
      }),
  };
}

function sseResponse(chunks: MockChunk[]): Response {
  const enc = new TextEncoder();
  const id = `chatcmpl-mock-${++chunkId}`;
  let i = 0;
  let finished = false;
  let hangForever = false;

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished) {
        controller.close();
        return;
      }
      // find next non-delay chunk; apply delays
      while (i < chunks.length) {
        const chunk = chunks[i++];
        if ("delayMs" in chunk && chunk.delayMs) {
          await sleep(chunk.delayMs);
          continue;
        }
        if ("hang" in chunk && chunk.hang) {
          hangForever = true;
          return; // stay open forever (client abort closes via cancel())
        }
        controller.enqueue(enc.encode(sseEvent(chunk, id)));
        return;
      }
      controller.enqueue(enc.encode("data: [DONE]\n\n"));
      finished = true;
    },
    cancel() {
      finished = true;
    },
  });

  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  });
}

function sseEvent(chunk: MockChunk, id: string): string {
  if ("raw" in chunk && chunk.raw) return chunk.raw;
  const delta: any = {};
  if ("content" in chunk && chunk.content !== undefined) delta.content = chunk.content;
  if ("reasoning" in chunk && chunk.reasoning !== undefined) delta.reasoning_content = chunk.reasoning;
  if ("tool" in chunk && chunk.tool) {
    delta.tool_calls = [
      {
        index: chunk.tool.index ?? 0,
        ...(chunk.tool.id ? { id: chunk.tool.id } : {}),
        type: "function",
        function: {
          ...(chunk.tool.name ? { name: chunk.tool.name } : {}),
          ...(chunk.tool.args !== undefined ? { arguments: chunk.tool.args } : {}),
        },
      },
    ];
  }
  const payload: any = {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: "mock-model",
    choices: [{ index: 0, delta, finish_reason: "finish" in chunk && chunk.finish ? chunk.finish : null }],
  };
  if ("usage" in chunk && chunk.usage) {
    payload.choices = [];
    payload.usage = chunk.usage;
  }
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Standalone demo server (bun run test/mock-server.ts --serve --port 8099)
// ---------------------------------------------------------------------------

function demoScenario(): (body: any, state: MockState) => MockHandlerResult {
  return (body, state) => {
    const last = body?.messages?.[body.messages.length - 1];
    const lastRole = last?.role;
    if (state.count === 1) {
      // Batched multi-file read in ONE response (fragmented args on 2nd call)
      return [
        { content: "Inspecting the project files.\n" },
        { tool: { index: 0, id: "call_a", name: "read_file", args: '{"path": "src/index.ts"}' } },
        { tool: { index: 1, id: "call_b", name: "read_file", args: '{"pa' } },
        { tool: { index: 1, args: 'th": "src/util.ts"}' } },
        { finish: "tool_calls" },
      ];
    }
    if (lastRole === "tool" && state.count === 2) {
      return [
        { content: "Now editing and verifying with a shell command.\n" },
        { tool: { index: 0, id: "call_c", name: "edit_file", args: JSON.stringify({ path: "src/feature.ts", content: "// feature added by tokencode demo\nexport const feature = () => 42;\n" }) } },
        { tool: { index: 1, id: "call_d", name: "run_shell", args: '{"command": "echo demo-build-ok"}' } },
        { finish: "tool_calls" },
      ];
    }
    return [
      { content: "Done. Created src/feature.ts exporting feature() = 42, verified with the shell command (exit 0)." },
      { usage: { prompt_tokens: 900, completion_tokens: 24 } },
      { finish: "stop" },
    ];
  };
}

const argv = process.argv.slice(2);
if (argv.includes("--serve")) {
  const portIdx = argv.indexOf("--port");
  const port = portIdx !== -1 ? Number(argv[portIdx + 1]) : 8099;
  const server = Bun.serve({
    port,
    fetch(req) {
      const url = new URL(req.url);
      if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
      const state: MockState = { bodies: [], count: 0 };
      // demo server restarts its script per 3 requests
      (globalThis as any).__demoState ??= { bodies: [], count: 0 };
      const st = (globalThis as any).__demoState as MockState;
      void state;
      return req.json().then((body) => {
        st.bodies.push(body);
        st.count += 1;
        if (st.count > 3) {
          st.count = 1;
          st.bodies = [body];
        }
        return sseResponse(demoScenario()(body, st) as MockChunk[]);
      });
    },
  });
  console.log(`mock server (demo scenario) on http://localhost:${server.port}/v1/chat/completions`);
  setInterval(() => {}, 60_000);
}

export { demoScenario, sseResponse };
