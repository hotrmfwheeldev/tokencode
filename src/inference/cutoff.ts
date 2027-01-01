/** A reply that reaches its length limit in the middle of a long file: keep what was written, so that it can go on. */
import type { ToolCall } from "../types";
import { parseModelJson } from "../util";

const whole = (args: string) => { const v = parseModelJson(args); return v !== undefined && v !== null && typeof v === "object" && !Array.isArray(v); };

/** Arguments that every server accepts. llama.cpp answers HTTP 500 when the conversation holds half an object. */
export function soundArgs(args: string): string {
  try { const v = JSON.parse(args); if (v && typeof v === "object" && !Array.isArray(v)) return args; } catch { /* repaired below */ }
  return whole(args) ? JSON.stringify(parseModelJson(args)) : "{}";
}

/** The text of a string value, also when it stops in the middle. */
function value(args: string, name: string): { text: string; closed: boolean } | null {
  const m = args.match(new RegExp(`"${name}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)("?)`, "s"));
  if (!m) return null;
  const raw = m[1]!.replace(/[\n\r\t]/g, (c) => ({ "\n": "\\n", "\r": "\\r", "\t": "\\t" })[c]!).replace(/\\u[0-9a-fA-F]{0,3}$/, "");
  try { return { text: JSON.parse(`"${raw}"`), closed: m[2] === '"' }; } catch { return null; }
}

/**
 * Makes an unfinished call usable. For a new file, or a part being added, the complete lines are kept. Anything else
 * could damage a file, so nothing is done. Returns what to tell the model and the user, or null when the call is fine.
 */
export function finishCall(call: ToolCall, exists: (path: string) => boolean): { call: ToolCall; told: string; kept: boolean } | null {
  if (whole(call.args)) return null;
  const path = value(call.args, "path"), content = value(call.args, "content"), append = /"append"\s*:\s*true/.test(call.args);
  const text = content && (content.closed ? content.text : content.text.slice(0, content.text.lastIndexOf("\n") + 1));
  if (call.name === "edit_file" && path?.closed && text && text.trim() && (append || !exists(path.text))) {
    const end = text.trimEnd().split("\n").slice(-3).join("\n");
    return {
      call: { ...call, args: JSON.stringify({ path: path.text, ...(append ? { append: true } : {}), content: text }) }, kept: true,
      told: `Your reply reached its length limit, so only the complete lines of ${path.text} up to this point were saved:\n${end}\nThe file is NOT finished. Continue now with edit_file {path, append: true, content}, starting with the next line. Do not repeat earlier lines. Keep each part under 200 lines.`,
    };
  }
  return {
    call: { ...call, args: "{}" }, kept: false,
    told: `Your ${call.name} call was cut off or malformed, and nothing was changed. Send it again with much less text. Write long files in parts of under 200 lines: first edit_file {path, content}, then edit_file {path, append: true, content} for each further part.`,
  };
}
