// Parser for tool calls written as text, used when the server does not return structured tool_calls.
// Accepts Qwen's XML form and Hermes-style JSON, both inside <tool_call> tags.
import type { ToolCall } from "../types";

export function parseTextCalls(text: string): { calls: ToolCall[]; rest: string; broken: boolean } {
  const calls: ToolCall[] = [];
  let rest = "", pos = 0, broken = false;
  const open = /^[ \t]*<tool_call>/gm;
  let m: RegExpExecArray | null;
  while ((m = open.exec(text))) {
    // Ignore examples quoted inside a fenced code block.
    const fences = text.slice(pos, m.index).match(/^[ \t]*```/gm)?.length ?? 0;
    if (fences % 2) continue;
    const body = text.slice(open.lastIndex);
    let name = "", args: Record<string, unknown> = {}, end = -1;
    const xml = body.match(/^\s*<function=([\w.-]+)>/);
    if (xml) {
      name = xml[1]!;
      let i = xml[0].length;
      const param = /^\s*<parameter=([\w.-]+)>\n?([\s\S]*?)\n?<\/parameter>(?=\s*(?:<parameter=|<\/function>))/;
      let p: RegExpMatchArray | null;
      while ((p = body.slice(i).match(param))) { args[p[1]!] = p[2]!; i += p[0].length; }
      const close = body.slice(i).match(/^\s*<\/function>\s*<\/tool_call>/);
      if (close) end = i + close[0].length;
    } else {
      // Try each closing tag until the JSON parses: arguments may contain the tag itself.
      for (let c = body.indexOf("</tool_call>"); c >= 0; c = body.indexOf("</tool_call>", c + 1)) {
        try {
          const j = JSON.parse(body.slice(0, c));
          name = j.name; args = typeof j.arguments === "string" ? JSON.parse(j.arguments) : j.arguments ?? {};
          end = c + "</tool_call>".length;
          break;
        } catch { /* try the next closing tag */ }
      }
    }
    if (end < 0 || !name) { broken = true; continue; } // never execute a truncated call
    rest += text.slice(pos, m.index);
    pos = open.lastIndex + end;
    open.lastIndex = pos;
    calls.push({ id: `text_${Date.now().toString(36)}_${calls.length}`, name, args: JSON.stringify(args), source: "fallback" });
  }
  return { calls, rest: (rest + text.slice(pos)).trim(), broken };
}

/** Every complete {"name", "arguments"} in a text, whatever stands around it and whatever the tool is called. Only for texts that should have been calls. */
export function looseCalls(text: string): { name: string; args: any }[] {
  const out: { name: string; args: any }[] = [];
  for (let i = text.indexOf("{"); i >= 0; i = text.indexOf("{", i)) {
    const end = closing(text, i);
    try {
      const j = JSON.parse(text.slice(i, end + 1)), args = typeof j.arguments === "string" ? JSON.parse(j.arguments) : j.arguments ?? j.parameters;
      if (typeof j.name === "string" && args && typeof args === "object" && !Array.isArray(args)) { out.push({ name: j.name, args }); i = end + 1; continue; }
    } catch { /* not one, or cut off */ }
    i++;
  }
  return out;
}
/** Where the object that begins at `i` ends. */
function closing(t: string, i: number): number {
  let depth = 0, quoted = false, end = i;
  for (; end < t.length; end++) {
    const c = t[end];
    if (quoted) { if (c === "\\") end++; else if (c === '"') quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === "{") depth++;
    else if (c === "}" && !--depth) break;
  }
  return end;
}

/**
 * A reply that is nothing but calls of offered tools, as plain JSON without tags. Dory 4B ended a task that way: it wrote
 * three read_file calls as text and nothing ran. Anything else in the reply, a fence or a word, makes it an answer.
 * `demanded`: the request allowed nothing but a call, so words before it and a fence around it do not matter.
 */
export function bareCalls(text: string, offered: string[], demanded = false): ToolCall[] {
  if (demanded) text = text.replace(/^[ \t]*<\/?tools?(?:_calls?)?>[ \t]*$/gm, "");
  if (demanded) text = text.match(/(?:^|\n)[ \t]*```(?:json|tool_call)?[ \t]*\n(\s*[{[][\s\S]*?)\n[ \t]*```\s*$/)?.[1] ?? text.slice(Math.max(0, text.search(/^[ \t]*[{[]/m)));
  const calls: ToolCall[] = [], t = text.trim().replace(/^\[(?=\s*\{)([\s\S]*)\]$/, "$1");
  for (let i = 0; i < t.length; ) {
    if (/[\s,;]/.test(t[i]!)) { i++; continue; }
    if (t[i] !== "{") return [];
    const end = closing(t, i);
    let j: any;
    try { j = JSON.parse(t.slice(i, end + 1)); if (typeof j.arguments === "string") j.arguments = JSON.parse(j.arguments); } catch { return []; } // also one that was cut off
    // Small models make up names for the tool that writes files: write_file, create_file.
    if (demanded && offered.includes("edit_file") && !offered.includes(j.name) && typeof j.name === "string" && typeof j.arguments?.path === "string" && (typeof j.arguments.content === "string" || typeof j.arguments.new_string === "string")) j.name = "edit_file";
    if (!offered.includes(j.name) || !j.arguments || typeof j.arguments !== "object" || Array.isArray(j.arguments) || Object.keys(j).some((k) => !["name", "arguments", "id", "type"].includes(k))) return [];
    calls.push({ id: `text_${Date.now().toString(36)}_${calls.length}`, name: j.name, args: JSON.stringify(j.arguments), source: "fallback" });
    i = end + 1;
  }
  return calls;
}
