/**
 * tokencode — tool registry + dispatch.
 */
import type { OpenAIToolSpec, ToolCall, ToolContext, ToolDef, ToolResult } from "../types";
import { fmtMs, parseModelJson } from "../util";
import { readFileTool } from "./read";
import { editFileTool } from "./edit";
import { searchCodeTool } from "./search";
import { runShellTool } from "./shell";
import { checkJobTool } from "./job";
import { listFilesTool, outlineTool, viewImageTool } from "./extra";

export const CORE_TOOL_DEFS: ToolDef[] = [readFileTool, editFileTool, searchCodeTool, runShellTool, checkJobTool, outlineTool, listFilesTool, viewImageTool];

export class ToolRegistry {
  private defs = new Map<string, ToolDef>();

  constructor(defs: ToolDef[] = []) {
    for (const d of defs) this.add(d);
  }

  add(def: ToolDef): void {
    if (this.defs.has(def.name)) throw new Error(`duplicate tool name: ${def.name}`);
    this.defs.set(def.name, def);
  }

  remove(name: string): void {
    this.defs.delete(name);
  }

  get(name: string): ToolDef | undefined {
    return this.defs.get(name);
  }

  list(): ToolDef[] {
    return [...this.defs.values()];
  }

  names(): string[] {
    return [...this.defs.keys()];
  }

  toOpenAI(): OpenAIToolSpec[] {
    return this.list().map((d) => ({
      type: "function" as const,
      function: { name: d.name, description: d.description, parameters: d.parameters },
    }));
  }
}

/**
 * Parse + run one tool call. Never throws: every failure becomes an error
 * ToolResult the model can react to. Times the call and feeds metrics.
 */
export async function dispatchTool(registry: ToolRegistry, call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
  const t0 = performance.now();
  const finish = (result: ToolResult): ToolResult => {
    const ms = performance.now() - t0;
    // NOTE: metrics are recorded by the scheduler (single source of truth);
    // direct dispatches only log.
    ctx.log.event("tool.done", { id: call.id, name: call.name, ok: result.ok, ms: Math.round(ms) });
    return result;
  };

  if (ctx.signal.aborted) {
    return finish({ ok: false, output: "cancelled before execution" });
  }

  const def = registry.get(call.name);
  if (!def) {
    return finish({
      ok: false,
      output: `unknown tool "${call.name}" — available tools: ${registry.names().join(", ")}`,
    });
  }

  const parsed = parseModelJson(call.args);
  if (parsed === undefined) {
    return finish({
      ok: false,
      output: `invalid JSON arguments for ${call.name}: ${call.args.slice(0, 200)}${call.args.length > 200 ? "…" : ""}`,
    });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return finish({ ok: false, output: `arguments for ${call.name} must be a JSON object` });
  }

  try {
    const result = await def.run(parsed, ctx);
    return finish(result);
  } catch (err: any) {
    return finish({ ok: false, output: `tool ${call.name} crashed: ${err?.message ?? err}` });
  }
}

export { fmtMs };
