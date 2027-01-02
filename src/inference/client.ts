/**
 * tokencode — OpenAI-compatible streaming inference client (target: llama.cpp).
 *
 * - Streaming SSE with tool-call support and fragmented-argument assembly
 * - <think>/reasoning_content handling (streamed separately, not mixed into content)
 * - Time-to-first-token + tokens/sec measurement
 * - Request timeout + idle-stream watchdog
 * - Retry ONLY when no token has been generated yet (safe)
 * - Text-protocol fallback when no native tool calls come back
 */
import type { ChatMessage, ChatResponse, Config, Logger, OpenAIToolSpec, ToolCall, ToolMetrics } from "../types";
import { InferError } from "../types";
import { soundArgs } from "./cutoff";
import { LoopWatch } from "./loops";
import { consumeSSE } from "./sse";
import { bareCalls, parseTextCalls } from "./strictcalls";
import { assembleToolCalls, extractTextToolCalls, type RawToolDelta } from "./toolparse";
import { briefly, thinkingFields } from "../thinking";
import { estimateTokens } from "../util";

export interface ChatParams {
  messages: ChatMessage[];
  tools?: OpenAIToolSpec[];
  /** the tools are shown but may not be used */
  noTools?: boolean;
  /** the reply has to call this tool ("*": any) */
  must?: string;
  /** most tokens of thinking for this request, whatever level was chosen */
  brief?: number;
  signal?: AbortSignal;
  onContent?: (delta: string) => void;
  onReasoning?: (delta: string) => void;
  /** settings for this request only */
  sampling?: Record<string, unknown>;
  /** tokens of the prompt read so far, as llama.cpp reports them */
  onRead?: (done: number, total: number, perSecond: number) => void;
  /** a tool call is being written: its name and the arguments so far */
  onCall?: (name: string, args: string) => void;
}

interface ThinkSplitterState {
  decided: boolean;
  inThink: boolean;
  pending: string;
}

const IDLE_TIMEOUT_MS = 90_000;

export class InferenceClient {
  private plain = new Set<string>();
  constructor(
    private cfg: Config,
    private log: Logger,
    private metrics: ToolMetrics
  ) {}

  get endpoint(): string {
    return this.cfg.endpoint;
  }

  async chat(params: ChatParams): Promise<ChatResponse> {
    const t0 = performance.now();
    let ttft: number | null = null;
    let retries = 0;
    let genMs = 0;
    let tokensOut = 0;
    let promptTokens: number | null = null;

    const maxAttempts = this.cfg.maxRetries + 1;
    let attempt = 0;
    // Loop continues only for retryable failures that occurred BEFORE any token.
    for (;;) {
      attempt += 1;
      try {
        const res = await this.attemptOnce(params, {
          onFirstToken: () => {
            if (ttft === null) ttft = performance.now() - t0;
          },
          onContent: params.onContent,
          onReasoning: params.onReasoning,
          onDelta: () => {
            if (ttft === null) ttft = performance.now() - t0;
          },
          onUsage: (u) => {
            if (u.prompt_tokens != null) promptTokens = u.prompt_tokens;
            if (u.completion_tokens != null) tokensOut = u.completion_tokens;
          },
          onDone: (genTime, estTokens) => {
            genMs = genTime;
            if (tokensOut === 0) tokensOut = estTokens;
          },
        });
        this.metrics.recordRequest(ttft, genMs, tokensOut, promptTokens, retries);
        return { ...res, ttftMs: ttft, genMs, tokensOut, promptTokens, retries };
      } catch (err: any) {
        const isAborted = err instanceof InferError && err.kind === "aborted";
        if (isAborted) throw err;
        const retryable =
          err instanceof InferError &&
          (err.kind === "network" || (err.kind === "http" && (err.status === 429 || err.status === 408 || (err.status ?? 0) >= 500)));
        if (retryable && attempt < maxAttempts) {
          retries += 1;
          this.log.event("inference.retry", { attempt, kind: err.kind, status: err.status });
          await new Promise((r) => setTimeout(r, 400 * attempt));
          continue;
        }
        throw err;
      }
    }
  }

  /** Lets the server read this conversation ahead of time, so that the next message starts sooner. */
  async warm(messages: ChatMessage[], tools: OpenAIToolSpec[], signal: AbortSignal, onRead?: ChatParams["onRead"]): Promise<void> {
    await this.attemptOnce({ messages: [...messages, { role: "user", content: "." }], tools, signal, onRead }, { onFirstToken() {}, onDelta() {}, onUsage() {}, onDone() {} }, 1);
  }

  private async attemptOnce(
    params: ChatParams,
    hooks: {
      onFirstToken: () => void;
      onContent?: (delta: string) => void;
      onReasoning?: (delta: string) => void;
      onDelta: () => void;
      onUsage: (u: { prompt_tokens?: number; completion_tokens?: number }) => void;
      onDone: (genMs: number, estTokens: number) => void;
    },
    most = this.cfg.maxTokens
  ): Promise<Omit<ChatResponse, "ttftMs" | "genMs" | "tokensOut" | "promptTokens" | "retries">> {
    const t0 = performance.now();
    const ctrl = new AbortController();
    let timedOut = "";
    const onUserAbort = () => ctrl.abort();
    params.signal?.addEventListener("abort", onUserAbort, { once: true });
    if (params.signal?.aborted) ctrl.abort();
    const userAborted = () => !!params.signal?.aborted;

    let body: Record<string, unknown>;
    try {
      body = {
        model: this.cfg.model,
        messages: toWire(params.messages),
        stream: true,
        ...(this.cfg.temperature === null ? {} : { temperature: this.cfg.temperature }),
        max_tokens: most,
      };
      if (params.tools && params.tools.length > 0) {
        body.tools = params.tools;
        body.tool_choice = params.noTools ? "none" : params.must === "*" ? "required" : params.must ? { type: "function", function: { name: params.must } } : "auto"; // still sent, so that what the server has read already stays valid
      }
      if (!this.plain.has(this.cfg.endpoint)) {
        if (this.cfg.sendCachePrompt) body.cache_prompt = true;
        body.return_progress = true;
        body.chat_template_kwargs = { preserve_thinking: true };
        Object.assign(body, params.brief ? briefly(this.cfg.thinks, this.cfg.thinking, params.brief) : thinkingFields(this.cfg.thinks, this.cfg.thinking));
        if (this.cfg.streamOptionsUsage) body.stream_options = { include_usage: true };
      }
      if (params.sampling) {
        const { chat_template_kwargs, ...plain } = params.sampling;
        Object.assign(body, plain, chat_template_kwargs && body.chat_template_kwargs ? { chat_template_kwargs } : {});
        if ((chat_template_kwargs as any)?.enable_thinking === false) { delete body.reasoning_effort; delete body.thinking_budget_tokens; } // the two would contradict each other
      }
    } catch (err: any) {
      throw new InferError("parse", `failed to build request: ${err?.message ?? err}`);
    }

    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    // Long limit until the first token (prompt processing), then an idle limit. Never a total limit.
    const arm = (ms: number) => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = `no data from the model for ${ms}ms`;
        ctrl.abort();
      }, ms);
    };
    arm(this.cfg.requestTimeoutMs);

    let res: Response;
    try {
      res = await fetch(this.cfg.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.cfg.apiKey ? { authorization: `Bearer ${this.cfg.apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
        timeout: false, // Bun's 5 minute default would cut off slow local generations
      } as RequestInit);
    } catch (err: any) {
      if (userAborted()) throw new InferError("aborted", "request aborted");
      if (idleTimer) clearTimeout(idleTimer);
      if (timedOut) throw new InferError("timeout", timedOut);
      throw new InferError("network", `cannot reach ${this.cfg.endpoint}: ${err?.message ?? err} — is the local server running?`);
    }

    if (!res.ok) {
      let detail = "";
      try {
        detail = (await res.text()).slice(0, 2000);
      } catch {
        /* ignore */
      }
      const noRetryHint = res.status === 404 ? " — check that the endpoint path ends with /v1/chat/completions" : "";
      const limit = Number(detail.match(/"n_ctx"\s*:\s*(\d+)/)?.[1] ?? detail.match(/(?:context (?:size|length|window)|maximum context length)[^\d]{0,30}(\d{4,7})/i)?.[1]);
      if ((res.status === 400 || res.status === 413 || res.status === 500) && limit >= 1024 && limit < this.cfg.maxContextTokens) {
        this.cfg.maxContextTokens = limit;
        this.cfg.maxTokens = Math.min(this.cfg.maxTokens, Math.floor(limit / 4));
      }
      if (params.must && /tool_choice/i.test(detail)) { clearTimeout(idleTimer!); return this.attemptOnce({ ...params, must: undefined }, hooks, most); } // an older engine
      // A strict server may reject the llama.cpp extensions: retry once without them.
      if ((res.status === 400 || res.status === 422) && !this.plain.has(this.cfg.endpoint) && /cache_prompt|chat_template_kwargs|stream_options|return_progress|unknown|unrecognized|extra|unexpected/i.test(detail) && !/context/i.test(detail)) {
        this.plain.add(this.cfg.endpoint);
        return this.attemptOnce(params, hooks, most);
      }
      throw new InferError("http", `inference HTTP ${res.status}${noRetryHint}${reasonOf(detail)}`, { status: res.status, detail });
    }
    if (!res.body) {
      throw new InferError("network", "response had no body");
    }

    // -------------------------------------------------------------- streaming
    let content = "";
    let reasoning = "";
    let finishReason = "";
    const toolDeltas: RawToolDelta[] = [];
    const think: ThinkSplitterState = { decided: false, inThink: false, pending: "" };
    let firstTokenSeen = false;
    let writingSince = 0, writingMs = 0;
    /** Time spent writing. Reading the prompt is not part of it, or a quick model looks slow after a long wait. */
    const genTime = () => writingMs || (writingSince ? Math.max(performance.now() - writingSince, 1) : 0);

    const watch = { thought: new LoopWatch(), reply: new LoopWatch(true), call: new LoopWatch(true) };
    let looping = false, enough = false;
    // A forced call is a rule for the engine: it does not let the model end without one. One that writes the call as plain text, or the file itself,
    // then adds empty lines until it is out of tokens.
    const forced = !!params.must && !params.noTools;
    const look = (w: LoopWatch, piece: string) => { if (!looping && w.add(piece)) { looping = true; ctrl.abort(); } }; // also stops the server
    const emitContent = (delta: string) => {
      if (!delta) return;
      if (!firstTokenSeen) {
        firstTokenSeen = true;
        writingSince = performance.now();
        hooks.onFirstToken();
      }
      hooks.onDelta();
      // <think> tag handling
      const routed = routeThink(think, delta, this.cfg.thinkTags);
      if (routed.reasoning) {
        look(watch.thought, routed.reasoning);
        reasoning += routed.reasoning;
        hooks.onReasoning?.(routed.reasoning);
      }
      if (routed.content) {
        content += routed.content;
        if (forced && !enough && /\S\s*\n(?:[ \t]*\n){7,}[ \t]*$/.test(content.slice(-80))) { enough = true; ctrl.abort(); }
        if (!enough) look(watch.reply, routed.content);
        hooks.onContent?.(routed.content);
      }
    };

    let parseErrors = 0;
    let writing = { name: "", args: "" };
    const resetIdle = () => arm(firstTokenSeen ? IDLE_TIMEOUT_MS : this.cfg.requestTimeoutMs);

    try {
      let parser: { done: boolean; parseErrors: number };
      try {
        parser = await consumeSSE(
          res.body,
          (payload) => {
          resetIdle();
          let chunk: any;
          try {
            chunk = JSON.parse(payload);
          } catch {
            parseErrors += 1;
            return;
          }
          if (chunk?.usage) hooks.onUsage(chunk.usage);
          if (chunk?.timings?.predicted_ms > 0) writingMs = chunk.timings.predicted_ms; // measured by llama.cpp itself
          const read = chunk?.prompt_progress;
          if (read?.total > 0) params.onRead?.(read.processed ?? 0, read.total, read.time_ms > 200 ? ((read.processed - (read.cache ?? 0)) * 1000) / read.time_ms : 0);
          const choice = chunk?.choices?.[0];
          if (!choice) return;
          const delta = choice.delta ?? {};
          if (!delta.reasoning_content && typeof delta.reasoning === "string") delta.reasoning_content = delta.reasoning;
          if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
            if (!firstTokenSeen) {
              firstTokenSeen = true;
        writingSince = performance.now();
              hooks.onFirstToken();
            }
            hooks.onDelta();
            look(watch.thought, delta.reasoning_content);
            reasoning += delta.reasoning_content;
            hooks.onReasoning?.(delta.reasoning_content);
          }
          if (typeof delta.content === "string" && delta.content.length > 0) {
            emitContent(delta.content);
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = typeof tc.index === "number" ? tc.index : toolDeltas.length;
              if (tc.id) toolDeltas.push({ index: idx, id: tc.id, name: tc.function?.name, argsFragment: tc.function?.arguments ?? undefined });
              else toolDeltas.push({ index: idx, name: tc.function?.name, argsFragment: tc.function?.arguments ?? undefined });
              if (tc.function?.name) writing = { name: tc.function.name, args: "" };
              writing.args += tc.function?.arguments ?? "";
              look(watch.call, tc.function?.arguments ?? "");
              if (writing.name) params.onCall?.(writing.name, writing.args);
            }
            if (!firstTokenSeen) {
              firstTokenSeen = true;
        writingSince = performance.now();
              hooks.onFirstToken();
            }
            hooks.onDelta();
          }
          if (typeof choice.finish_reason === "string" && choice.finish_reason) {
            finishReason = choice.finish_reason;
          }
        },
          () => userAborted() || ctrl.signal.aborted
        );
      } catch (streamErr: any) {
        // Normalize transport-level aborts into InferError("aborted").
        if (enough && !userAborted()) parser = { done: true, parseErrors: 0 };
        else if (timedOut) throw new InferError("timeout", timedOut);
        else if (looping && !userAborted()) throw new InferError("loop", "the model kept repeating itself");
        else if (userAborted()) throw new InferError("aborted", "stream aborted by user");
        else throw streamErr;
      }
      if (parser.parseErrors > 0) this.log.event("inference.sse_parse_errors", { n: parser.parseErrors });
      if (userAborted()) throw new InferError("aborted", "stream aborted by user");
      if (timedOut) throw new InferError("timeout", timedOut);
      if (looping) throw new InferError("loop", "the model kept repeating itself");

      // Flush any pending think-tag tail.
      const flushed = flushThink(think);
      if (flushed.reasoning) {
        reasoning += flushed.reasoning;
        hooks.onReasoning?.(flushed.reasoning);
      }
      if (flushed.content) {
        content += flushed.content;
        hooks.onContent?.(flushed.content);
      }

      // ------------------------------------------------ final tool-call assembly
      let toolCalls: ToolCall[] = [];
      if (finishReason === "tool_calls" || toolDeltas.length > 0) {
        toolCalls = assembleToolCalls(toolDeltas);
        for (const c of toolCalls) {
          if (!c.name) {
            this.log.event("inference.tool_call_missing_name", { id: c.id });
          }
        }
        toolCalls = toolCalls.filter((c) => c.name);
      }

      // Fallback: no native calls, but the model wrote <tool_call> blocks.
      let finalContent = content;
      if (toolCalls.length === 0 && this.cfg.fallbackToolParse && content.trim() !== "") {
        const strict = parseTextCalls(content);
        const bare = strict.calls.length || params.noTools ? [] : bareCalls(content, forced && params.must !== "*" ? [params.must!] : (params.tools ?? []).map((t) => t.function.name), forced);
        const extracted = bare.length ? { calls: bare, content: "" } : this.cfg.looseToolParse ? extractTextToolCalls(content) : { calls: strict.calls.map((c) => ({ ...c, source: "fallback" as const })), content: strict.rest };
        if (extracted.calls.length > 0) {
          toolCalls = extracted.calls;
          finalContent = extracted.content;
          this.log.event("inference.fallback_tool_calls", { n: extracted.calls.length });
        }
      }

      hooks.onDone(genTime(), estimateTokens(content) + toolCalls.reduce((a, c) => a + estimateTokens(c.args) + 8, 0));
      return { content: enough ? finalContent.trimEnd() : finalContent, reasoning, toolCalls, finishReason: finishReason || "stop", aborted: false };
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
    }
  }
}

// ---------------------------------------------------------------------------
// <think> tag routing
// ---------------------------------------------------------------------------

function routeThink(state: ThinkSplitterState, delta: string, mode: "auto" | "strip" | "keep"): { content: string; reasoning: string } {
  if (mode === "keep") return { content: delta, reasoning: "" };
  if (!state.decided) {
    state.pending += delta;
    const t = state.pending.trimStart();
    if (t.length === 0) return { content: "", reasoning: "" }; // undecided, whitespace only
    const TAG = "<think>";
    // If what we have so far could still become "<think>", keep buffering —
    // the tag may arrive split across many chunks.
    if (t.length < TAG.length && TAG.startsWith(t)) {
      return { content: "", reasoning: "" };
    }
    if (t.startsWith(TAG)) {
      state.decided = true;
      state.inThink = true;
      const rest = state.pending.slice(state.pending.indexOf(TAG) + TAG.length);
      state.pending = "";
      if (rest === "") return { content: "", reasoning: "" };
      return routeThink(state, rest, mode);
    }
    state.decided = true;
    const out = state.pending;
    state.pending = "";
    return { content: out, reasoning: "" };
  }
  if (!state.inThink) return { content: delta, reasoning: "" };

  // Inside <think>: watch for the closing tag; hold back a few chars in case
  // the tag is split across chunks.
  state.pending += delta;
  const closeIdx = state.pending.indexOf("</think>");
  if (closeIdx === -1) {
    const hold = 8;
    if (state.pending.length <= hold) return { content: "", reasoning: "" };
    const emit = state.pending.slice(0, state.pending.length - hold);
    state.pending = state.pending.slice(state.pending.length - hold);
    return { content: "", reasoning: emit };
  }
  const reasoning = state.pending.slice(0, closeIdx);
  const rest = state.pending.slice(closeIdx + 8);
  state.pending = "";
  state.inThink = false;
  return { content: rest, reasoning };
}

function flushThink(state: ThinkSplitterState): { content: string; reasoning: string } {
  const pending = state.pending;
  state.pending = "";
  if (!state.decided) return { content: pending, reasoning: "" };
  if (state.inThink) return { content: "", reasoning: pending };
  return { content: pending, reasoning: "" };
}

/** Public helper so tests / UI can pre-check reachability. */
export async function checkEndpointHealth(endpoint: string, timeoutMs = 3000): Promise<{ ok: boolean; detail?: string }> {
  try {
    const base = endpoint.replace(/\/chat\/completions\/?$/, "");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const res = await fetch(base + "/models", { signal: ctrl.signal });
    clearTimeout(timer);
    return { ok: res.ok, detail: res.ok ? undefined : `HTTP ${res.status}` };
  } catch (err: any) {
    return { ok: false, detail: err?.message ?? String(err) };
  }
}

/** Stable serialisation: one system message, reasoning sent back so the KV prefix still matches. */
/** What the server says went wrong, in one line. */
function reasonOf(detail: string): string {
  let text = detail;
  try { const e = JSON.parse(detail); text = String(e.error?.message ?? e.message ?? e.error ?? ""); } catch { /* plain text */ }
  text = text.replace(/\s+/g, " ").trim().slice(0, 300);
  return text && !text.startsWith("<") ? `: ${text}` : "";
}

export function toWire(messages: ChatMessage[]): unknown[] {
  let lead = 0;
  while (messages[lead]?.role === "system") lead++;
  const out: unknown[] = lead ? [{ role: "system", content: messages.slice(0, lead).map((m) => m.content).join("\n\n") }] : [];
  for (const { reasoning, images, ...m } of messages.slice(lead)) {
    out.push({
      ...m,
      ...(m.tool_calls ? { tool_calls: m.tool_calls.map((c) => ({ ...c, function: { ...c.function, arguments: soundArgs(c.function.arguments) } })) } : {}),
      ...(reasoning ? { reasoning_content: reasoning } : {}),
      ...(images?.length ? { content: [{ type: "text", text: m.content }, ...images.map((url) => ({ type: "image_url", image_url: { url } }))] } : {}),
    });
  }
  return out;
}
