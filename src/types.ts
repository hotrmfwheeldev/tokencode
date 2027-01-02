/**
 * tokencode — shared types.
 *
 * This module is intentionally dependency-free (types apart): every other module may import
 * from it without creating cycles.
 */
import type { Finding } from "./review";
import type { Level, Thinks } from "./thinking";

// ---------------------------------------------------------------------------
// Conversation primitives
// ---------------------------------------------------------------------------

export type Role = "system" | "user" | "assistant" | "tool";

export interface FunctionCallSpec {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/** OpenAI chat-completions message shape. */
export interface ChatMessage {
  reasoning?: string;
  images?: string[];
  role: Role;
  content: string;
  tool_calls?: FunctionCallSpec[];
  tool_call_id?: string;
  name?: string;
}

/** A single parsed tool call requested by the model. */
export interface ToolCall {
  id: string;
  name: string;
  /** Raw JSON arguments string exactly as produced by the model. */
  args: string;
  /** Where the call came from. */
  source: "native" | "fallback";
}

export interface ToolResult {
  ok: boolean;
  output: string;
  /** Structured info for metrics / UI. Never sent to the model. */
  meta?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export type ThinkTagMode = "auto" | "strip" | "keep";

export interface Config {
  /** Full chat-completions URL, e.g. http://localhost:8080/v1/chat/completions */
  endpoint: string;
  model: string;
  apiKey: string;
  /** null: what the model file or the server recommends */
  temperature: number | null;
  maxTokens: number;
  /** Engine-side soft budget used for compaction decisions (not sent to server). */
  maxContextTokens: number;
  /** True unless the user set maxContextTokens: then the detected size is used as is. */
  autoContext: boolean;
  /** Fraction of maxContextTokens at which compaction triggers (0..1). */
  compactTrigger: number;
  maxSteps: number;
  toolConcurrency: number;
  shellTimeoutMs: number;
  shellOutputCapChars: number;
  readLineCap: number;
  searchMaxResults: number;
  requestTimeoutMs: number;
  maxRetries: number;
  /** Parse <tool_call> JSON blocks from plain text when the API returns none. */
  fallbackToolParse: boolean;
  /** llama.cpp extension: reuse prompt cache. Harmless for most servers. */
  sendCachePrompt: boolean;
  /** Ask for stream usage stats (some strict servers reject it). */
  streamOptionsUsage: boolean;
  approval: "risky" | "all" | "off";
  looseToolParse: boolean;
  vision: boolean;
  /** how many agents can work at once with the active model, and for how many it was started */
  seats: { can: number; on: number; /** why it is only one */ why?: string };
  /** what the active model can do about thinking, and the level that was chosen */
  thinks: Thinks | null;
  thinking: Level | null;
  verify: string;
  llamaServer: string;
  modelDirs: string[];
  engine: string;
  engines: Record<string, { url?: string; apiKey?: string; start?: string; models?: Record<string, string> }>;
  thinkTags: ThinkTagMode;
  shell: string;
  /** Directory for JSONL session logs; null disables logging. */
  logDir: string | null;
  uiVerbose: boolean;
  /** Download new versions and install them on the next start. */
  autoUpdate: boolean;
}

// ---------------------------------------------------------------------------
// Services (structural interfaces so modules stay decoupled)
// ---------------------------------------------------------------------------

export interface Logger {
  event(name: string, data?: unknown): void;
  error(name: string, data?: unknown): void;
  close(): void;
}

export interface ToolMetrics {
  recordTool(name: string, ms: number, ok: boolean): void;
  recordBatch(peakConcurrent: number, ops: number, ms: number): void;
  recordRequest(ttftMs: number | null, genMs: number, tokensOut: number, promptTokens: number | null, retries: number): void;
  recordCompaction(tokensBefore: number, tokensAfter: number): void;
  recordContext(tokens: number): void;
  recordTurn(ms: number, steps: number, toolOps: number): void;
}

export interface LockManagerLike {
  runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T>;
  activeKeys(): string[];
}

export interface JobView {
  id: string;
  command: string;
  cwd: string;
  status: "running" | "done" | "failed" | "killed";
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
  source: string;
}

export interface JobManagerLike {
  spawn(command: string, cwd: string, opts?: { source?: string; timeoutMs?: number }): JobView;
  get(id: string): JobView | undefined;
  list(): JobView[];
  text(id: string, stream: "out" | "err"): string;
  tail(id: string, stream: "out" | "err" | "both", maxChars: number): string;
  kill(id: string, sig?: string): boolean;
  wait(id: string, timeoutMs: number, signal?: AbortSignal): Promise<{ job: JobView; finished: boolean }>;
  disposeAll(): void;
}

/** Runtime context handed to every tool invocation. */
export interface ToolContext {
  approve?: (command: string, reason: string) => Promise<boolean>;
  /** In a swarm: null, or why this agent may not write the file. */
  mayWrite?: (file: string) => string | null;
  /** In a swarm: what this agent should know before its next step, once. */
  news?: () => string | null;
  /** Starts the engine again if it ended. */
  revive?: (signal: AbortSignal) => Promise<void>;
  /** the first reply has to call this tool ("*": any) */
  must?: string;
  /** the only tools for this message, if not all */
  only?: string[];
  /** what a call of another tool is told */
  onlyWhy?: string;
  /** Has the finished work looked at in a fresh chat. A text says why that did not work. */
  look?: (brief: string, signal: AbortSignal) => Promise<Finding[] | string>;
  /** an address the user, a file or a tool named in this chat */
  mentioned?: (url: string) => boolean;
  root: string;
  cfg: Config;
  jobs: JobManagerLike;
  locks: LockManagerLike;
  metrics: ToolMetrics;
  log: Logger;
  signal: AbortSignal;
  /** Called before a file is written, so the task's edits can be undone. */
  recordEdit?(abs: string, before: Buffer | null, mode?: number): void;
  /** Tools that change repository state call this so the repo map refreshes. */
  markRepoDirty(): void;
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

/** Scheduler classification of a tool. */
export type ToolKind = "read" | "write" | "shell" | "job";

export interface ToolDef {
  name: string;
  description: string;
  /** JSON schema for the function parameters. */
  parameters: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
  kind: ToolKind;
  /**
   * Workspace-relative paths this call touches; used by the scheduler for
   * dependency analysis. Shell/check_job tools return [].
   */
  paths?(args: any): string[];
  run(args: any, ctx: ToolContext): Promise<ToolResult>;
}

export interface OpenAIToolSpec {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: ToolDef["parameters"];
  };
}

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

export interface StreamStats {
  ttftMs: number | null;
  genMs: number;
  tokensOut: number;
  tokensPerSec: number;
  finishReason: string;
  contextTokens: number | null;
  retries: number;
}

export interface ChatResponse {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
  finishReason: string;
  ttftMs: number | null;
  genMs: number;
  tokensOut: number;
  promptTokens: number | null;
  retries: number;
  aborted: boolean;
}

// ---------------------------------------------------------------------------
// Context management
// ---------------------------------------------------------------------------

export type MsgKind = "system" | "env" | "user" | "assistant" | "tool" | "note";

export interface StoredMessage {
  msg: ChatMessage;
  kind: MsgKind;
  /** User-initiated turn this message belongs to (monotonic). */
  turn: number;
  /** Agent inference step within the turn (monotonic across the session). */
  step: number;
  tokens: number;
  pinned?: boolean;
  compacted?: boolean;
}

export interface CompactionReport {
  tokensBefore: number;
  tokensAfter: number;
  stubbedToolResults: number;
  truncatedAssistant: number;
  droppedTurns: number;
}

export interface TurnResult {
  userText: string;
  steps: number;
  toolOps: number;
  cancelled: boolean;
  truncated: boolean;
  wallMs: number;
  finalText: string;
  /** The chat was shortened after the reply, so the model has not read it in this form. */
  shortened: boolean;
  error?: string;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class PathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathError";
  }
}

export class InferError extends Error {
  kind: "http" | "network" | "timeout" | "aborted" | "parse" | "loop";
  status?: number;
  detail?: string;
  constructor(kind: InferError["kind"], message: string, opts?: { status?: number; detail?: string }) {
    super(message);
    this.name = "InferError";
    this.kind = kind;
    this.status = opts?.status;
    this.detail = opts?.detail;
  }
}
