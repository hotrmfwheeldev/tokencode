/**
 * tokencode — dependency-aware parallel tool scheduler.
 *
 * The model may emit MANY tool calls in one response. This scheduler executes
 * them with maximum safe parallelism:
 *
 *   Wave A  file reads + file writes + explicitly `independent` shells
 *           - calls touching DIFFERENT paths run concurrently (up to
 *             toolConcurrency workers)
 *           - calls touching the SAME path run in the model's emission order
 *   Wave B  shells (foreground and background) — start only after Wave A
 *           finishes, because shells usually consume the edited files
 *   Wave C  check_job calls referencing a job spawned inside this same batch
 *           — run after Wave B so they observe the freshly started job
 *
 * Result order always matches the model's tool_call order. A failed or
 * malformed call never prevents other calls from running. Cancellation
 * converts not-yet-started calls into "cancelled" results.
 */
import type { ToolCall, ToolContext, ToolDef, ToolResult } from "./types";
import { accessOf, conflicts, type Access } from "./access";
import { LockManager } from "./locks";
import { JobManager } from "./jobs";
import type { Metrics } from "./metrics";
import type { Logger } from "./types";
import { ToolRegistry, dispatchTool } from "./tools";
import { parseModelJson } from "./util";

export interface ScheduledResult {
  call: ToolCall;
  result: ToolResult;
  ms: number;
}

export interface SchedulerUI {
  batchStart(total: number): void;
  toolStart(name: string, target: string): void;
  toolEnd(name: string, target: string, ms: number, ok: boolean, brief: string): void;
  detail?(id: string, result: ToolResult, target: string): void;
  batchEnd(ops: number, ms: number, peakConcurrent: number): void;
  image?(path: string): void;
}

interface Planned {
  index: number;
  call: ToolCall;
  def: ToolDef | null;
  parsed: any;
  wave: number;
  paths: string[];
  /** check_job argument before wave resolution. */
  pendingJobRef?: string;
  preError?: ToolResult;
}

function toolTarget(def: ToolDef | null, parsed: any): string {
  if (!def) return "";
  switch (def.name) {
    case "read_file":
      return Array.isArray(parsed?.paths) ? `${parsed.paths.length} files` : String(parsed?.path ?? "");
    case "edit_file":
    case "make_media":
      return String(parsed?.path ?? "");
    case "search_code":
      return String(parsed?.pattern ?? "").slice(0, 40);
    case "run_shell":
      return String(parsed?.command ?? "").slice(0, 60);
    case "screen_do":
      return Array.isArray(parsed?.steps) ? parsed.steps.map((s: any) => (typeof s === "string" ? s : [s?.do, s?.app ?? s?.name ?? s?.keys ?? ""].filter(Boolean).join(" "))).join(", ").slice(0, 160) : "";
    case "search_web":
      return String(parsed?.query ?? "").slice(0, 80);
    case "read_page":
      return String(parsed?.url ?? "").replace(/^https?:\/\/(www\.)?/, "").slice(0, 80);
    case "check_job":
      return String(parsed?.job_id ?? "all");
    default:
      return "";
  }
}

function briefResult(def: ToolDef | null, r: ToolResult): string {
  if (def?.name === "read_file" && r.meta && typeof (r.meta as any).totalLines === "number") {
    const { totalLines: all, from, to } = r.meta as any;
    return from > 1 || to < all ? `lines ${from}-${to} of ${all}` : `${all} lines`;
  }
  if (def?.name === "search_code" && r.meta) return `${(r.meta as any).matches ?? 0} matches`;
  if (r.ok && def?.name === "search_web") return `${(r.meta as any)?.hits ?? 0} results`;
  if (r.ok && def?.name === "read_page") return "read";
  if (def?.name === "run_shell" && (r.meta as any)?.exitCode != null) return `exit ${(r.meta as any).exitCode}`;
  if (r.ok && def?.name === "view_image") return "shown";
  if (r.ok && def?.name === "outline") return "";
  const line = r.output.split("\n").find((l) => l.trim() !== "") ?? "";
  return line.slice(0, 80);
}

export class Scheduler {
  constructor(
    private registry: ToolRegistry,
    private locks: LockManager,
    private jobs: JobManager,
    private ui: SchedulerUI,
    private metrics: Metrics,
    private log: Logger,
    private concurrency: number
  ) {}

  async execute(calls: ToolCall[], ctx: ToolContext): Promise<ScheduledResult[]> {
    const t0 = performance.now();
    const plans = this.plan(calls, ctx.only, ctx.onlyWhy);
    const total = calls.length;
    const results: ScheduledResult[] = new Array(total);
    let peak = 0;
    let running = 0;

    this.ui.batchStart(total);

    const access = plans.map((p) => (p.preError ? ({ kind: "none" } as Access) : accessOf(p.call.name, p.parsed, ctx.root)));
    const done: Promise<boolean>[] = [];
    const waiting: (() => void)[] = [];
    let active = 0;
    for (const p of plans) {
      const deps = plans.slice(0, p.index).map((_, j) => j).filter((j) => conflicts(access[j], access[p.index]));
      done.push((async () => {
        const depOk = await Promise.all(deps.map((j) => done[j]));
        const skip = p.call.name === "run_shell" && deps.some((j, k) => access[j].kind === "write" && !depOk[k]);
        if (active >= Math.max(1, this.concurrency)) await new Promise<void>((r) => waiting.push(r));
        else active += 1;
        peak = Math.max(peak, ++running);
        const target = toolTarget(p.def, p.parsed);
        const started = performance.now();
        let result: ToolResult;
        if (p.preError) result = p.preError;
        else if (ctx.signal.aborted) result = { ok: false, output: "cancelled before execution" };
        else if (skip) result = { ok: false, output: "skipped: an edit earlier in this batch failed; fix it, then run the command" };
        else {
          this.ui.toolStart(p.call.name, target);
          try {
            result = await dispatchTool(this.registry, p.call, ctx);
          } catch (err: any) {
            result = { ok: false, output: `tool execution failed: ${err?.message ?? err}` };
          }
        }
        const ms = performance.now() - started;
        const image = (result.meta as any)?.image;
        if (result.ok && typeof image === "string") this.ui.image?.(image);
        results[p.index] = { call: p.call, result, ms };
        this.metrics.recordTool(p.call.name, ms, result.ok);
        this.log.event("tool.exec", { name: p.call.name, target, ok: result.ok, ms: Math.round(ms) });
        this.ui.toolEnd(p.call.name, target, ms, result.ok, briefResult(p.def, result));
        this.ui.detail?.(p.call.id, result, target);
        running -= 1;
        const next = waiting.shift();
        if (next) next();
        else active -= 1;
        return result.ok;
      })());
    }
    await Promise.all(done);

    const ms = performance.now() - t0;
    this.metrics.recordBatch(peak, total, ms);
    this.ui.batchEnd(total, ms, peak);
    // Defensive: fill any gaps (should be impossible).
    for (let i = 0; i < total; i++) {
      if (!results[i]) results[i] = { call: calls[i], result: { ok: false, output: "internal: no result produced" }, ms: 0 };
    }
    return results;
  }

  // ------------------------------------------------------------------ planning

  private plan(calls: ToolCall[], only?: string[], why?: string): Planned[] {
    return calls.map((call, index) => {
      const def = this.registry.get(call.name) ?? null;
      const parsed = parseModelJson(call.args);
      const p: Planned = { index, call, def, parsed, wave: 0, paths: [] };
      if (!def) {
        p.preError = { ok: false, output: `unknown tool "${call.name}" — available: ${this.registry.names().join(", ")}` };
        return p;
      }
      if (only && !only.includes(call.name)) {
        p.preError = { ok: false, output: why ?? `${call.name} is not for this message, which is not about the project. Write the answer directly in your reply.` };
        return p;
      }
      if (parsed === undefined || parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        p.preError = { ok: false, output: `invalid JSON arguments for ${call.name}: ${String(call.args ?? "").slice(0, 200)}` };
        return p;
      }
      if (def.paths) {
        try {
          p.paths = (def.paths(parsed) ?? []).filter((x) => typeof x === "string" && x !== "");
        } catch {
          p.paths = [];
        }
      }
      if (def.name === "run_shell") {
        p.wave = parsed.independent === true ? 0 : 1;
      }
      if (def.name === "check_job" && typeof parsed.job_id === "string") {
        p.pendingJobRef = parsed.job_id;
      }
      return p;
    });
  }
}
