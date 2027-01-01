/**
 * tokencode — tool-call assembly and text fallback parsing.
 *
 * Two responsibilities:
 *   1. Assemble fragmented OpenAI streaming tool_calls (index-keyed, with
 *      `arguments` arriving in many small pieces).
 *   2. Fallback extraction of tool calls from plain model text using the
 *      Hermes/Qwen `<tool_call>{...}</tool_call>` protocol, when the server
 *      did not produce structured tool calls.
 */
import type { ToolCall } from "../types";
import { extractJsonObjects, parseModelJson } from "../util";

// ---------------------------------------------------------------------------
// 1. Streaming assembly
// ---------------------------------------------------------------------------

export interface RawToolDelta {
  index: number;
  id?: string;
  name?: string;
  argsFragment?: string;
}

let fallbackIdSeq = 0;

/** Assemble per-index deltas into complete tool calls (order preserved). */
export function assembleToolCalls(deltas: RawToolDelta[]): ToolCall[] {
  const slots = new Map<number, { id: string | null; name: string | null; args: string }>();
  for (const d of deltas) {
    let slot = slots.get(d.index);
    if (!slot) {
      slot = { id: null, name: null, args: "" };
      slots.set(d.index, slot);
    }
    if (d.id) slot.id = d.id;
    if (d.name) slot.name = d.name;
    if (d.argsFragment) slot.args += d.argsFragment;
  }
  const calls: ToolCall[] = [];
  const sorted = [...slots.entries()].sort((a, b) => a[0] - b[0]);
  for (const [, slot] of sorted) {
    if (!slot.name) continue; // cannot identify the tool — drop (logged upstream)
    fallbackIdSeq += 1;
    calls.push({
      id: slot.id ?? `tokencode_call_${fallbackIdSeq}`,
      name: slot.name,
      args: slot.args === "" ? "{}" : slot.args,
      source: "native",
    });
  }
  return calls;
}

// ---------------------------------------------------------------------------
// 2. Text fallback (<tool_call> protocol)
// ---------------------------------------------------------------------------

const TOOL_CALL_RE = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;

interface ExtractedCall {
  name?: unknown;
  arguments?: unknown;
  args?: unknown;
  function?: { name?: unknown; arguments?: unknown };
}

/**
 * Extract tool calls from plain text. Returns the calls plus the cleaned
 * content (tool-call blocks removed, blank lines collapsed).
 */
export function extractTextToolCalls(text: string): { calls: ToolCall[]; content: string } {
  const calls: ToolCall[] = [];
  let clean = text;

  TOOL_CALL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOOL_CALL_RE.exec(text)) !== null) {
    const parsed = parseModelJson(match[1]) as ExtractedCall | undefined;
    if (!parsed) continue;
    const name = normalizeName(parsed.name ?? parsed.function?.name);
    const rawArgs = parsed.arguments ?? parsed.args ?? parsed.function?.arguments;
    if (!name) continue;
    fallbackIdSeq += 1;
    calls.push({
      id: `tokencode_fb_${fallbackIdSeq}`,
      name,
      args: stringifyArgs(rawArgs),
      source: "fallback",
    });
  }

  if (calls.length > 0) {
    clean = text.replace(TOOL_CALL_RE, "");
    clean = clean.replace(/\n{3,}/g, "\n\n").trim();
    return { calls, content: clean };
  }

  // Small models frequently wrap their JSON tool call in a markdown fence
  // (```json ... ```). Strip any fenced blocks and retry whole-response JSON
  // parsing on the fenced payload itself.
  const FENCE_RE = /```[a-zA-Z0-9_]*\s*\n([\s\S]*?)```/g;
  let fenced = "";
  let m: RegExpExecArray | null;
  while ((m = FENCE_RE.exec(text)) !== null) fenced += m[1] + "\n";
  const strippedText = fenced.trim() !== "" ? fenced : text;

  // Whole-response JSON protocol: {"name": ..., "arguments": {...}} or
  // {"tool_calls": [{name, arguments}, ...]} — or a bare JSON array of
  // tool-call objects, which small models emit surprisingly often.
  const trimmed = strippedText.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    const parsed = parseModelJson(trimmed) as any;
    if (parsed && typeof parsed === "object") {
      const candidates: any[] = Array.isArray(parsed) ? parsed : Array.isArray(parsed.tool_calls) ? parsed.tool_calls : [];
      for (const c of candidates) {
        const name = normalizeName(c?.name ?? c?.function?.name);
        if (!name) continue;
        fallbackIdSeq += 1;
        calls.push({ id: `tokencode_fb_${fallbackIdSeq}`, name, args: stringifyArgs(c?.arguments ?? c?.args ?? c?.function?.arguments), source: "fallback" });
      }
      if (calls.length > 0) return { calls, content: "" };
      const name = normalizeName(parsed.name);
      if (name && (parsed.arguments !== undefined || parsed.args !== undefined)) {
        fallbackIdSeq += 1;
        calls.push({ id: `tokencode_fb_${fallbackIdSeq}`, name, args: stringifyArgs(parsed.arguments ?? parsed.args), source: "fallback" });
        return { calls, content: "" };
      }
    }
  }

  // Last resort: concatenated / JSONL-style `{"name":...}{"name":...}` blobs.
  // Recover every complete top-level object and treat tool-call-shaped ones
  // as calls; any non-tool text around them stays as visible content.
  if (calls.length === 0 && strippedText.includes("{")) {
    const objs = extractJsonObjects(strippedText);
    let sawTool = false;
    for (const c of objs) {
      const name = normalizeName(c?.name ?? c?.function?.name);
      if (!name) continue;
      fallbackIdSeq += 1;
      sawTool = true;
      calls.push({ id: `tokencode_fb_${fallbackIdSeq}`, name, args: stringifyArgs(c?.arguments ?? c?.args ?? c?.function?.arguments), source: "fallback" });
    }
    if (sawTool) {
      let content = text.replace(FENCE_RE, "");
      content = content.replace(TOOL_CALL_RE, "");
      content = content.replace(/\{[^{}]*"name"[^{}]*\}/g, "").replace(/\n{3,}/g, "\n\n").trim();
      return { calls, content };
    }
  }

  return { calls: [], content: text };
}

function normalizeName(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

function stringifyArgs(v: unknown): string {
  if (v === undefined || v === null) return "{}";
  if (typeof v === "string") {
    const parsed = parseModelJson(v);
    return parsed !== undefined ? JSON.stringify(parsed) : v;
  }
  if (typeof v === "object") return JSON.stringify(v);
  return "{}";
}
