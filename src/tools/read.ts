/**
 * tokencode — read_file tool.
 *
 * Reads text files, optional ranges, and optional multi-file mode (`paths`) so the model can bulk-read in ONE tool call.
 * Only a range gets line numbers: with Qwen4's tokenizer they made source files 36% longer to read.
 * Binary files are refused. Output is capped (lines + chars).
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { ToolContext, ToolDef, ToolResult } from "../types";
import { declarations } from "./extra";
import { fmtBytes, headTail, isBinarySample, numberLines, relTo, safeResolve } from "../util";

const MAX_FILE_BYTES = 2 * 1024 * 1024;

export interface ReadOutputLine {
  path: string;
  body: string;
}

/**
 * Letters of a file that are given unasked, about 7,000 tokens. A model with its experts in normal memory reads longer ones for half a
 * minute, mostly for a few lines. Of those it gets the beginning and where everything is, and asks for the lines it needs.
 */
const WHOLE = 24_000, BEGIN = 6_000;
/** Several files come whole as long as they stay within this together, the smallest first. */
const TOGETHER = 60_000;
/** How much of a long file to show: whole lines up to `BEGIN` letters. */
function beginning(lines: string[], room: number): number {
  let n = 0;
  for (let size = 0; n < lines.length && (size += lines[n]!.length + 1) <= room; ) n++;
  return Math.max(1, n);
}

async function readSingleFile(absPath: string, root: string, offset: number, limit: number, numbers: boolean, whole = Infinity): Promise<ToolResult> {
  let stat;
  try {
    stat = await fsp.stat(absPath);
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      const dir = path.dirname(absPath);
      const base = path.basename(absPath);
      let hint = "";
      try {
        const siblings = await fsp.readdir(dir);
        const near = siblings.filter((s) => s.toLowerCase().includes(base.slice(0, 4).toLowerCase())).slice(0, 3);
        if (near.length) hint = ` similar: ${near.join(", ")}`;
      } catch {
        /* ignore */
      }
      return { ok: false, output: `file not found: ${relTo(root, absPath)}${hint}` };
    }
    return { ok: false, output: `cannot stat ${relTo(root, absPath)}: ${err?.message ?? err}` };
  }
  if (stat.isDirectory()) {
    return { ok: false, output: `${relTo(root, absPath)} is a directory — use search_code or run_shell 'ls' instead` };
  }
  if (stat.size > MAX_FILE_BYTES) {
    return {
      ok: false,
      output: `${relTo(root, absPath)} is ${fmtBytes(stat.size)} (limit ${fmtBytes(MAX_FILE_BYTES)}). Use a line range via offset/limit instead.`,
    };
  }
  const buf = await fsp.readFile(absPath);
  if (isBinarySample(buf)) {
    return { ok: false, output: `${relTo(root, absPath)} looks binary — read_file only handles text files` };
  }
  const allLines = buf.toString("utf8").split("\n");
  // A trailing newline produces a final empty element; drop it for display.
  if (allLines.length > 0 && allLines[allLines.length - 1] === "") allLines.pop();
  const total = allLines.length;

  const start = Math.max(1, Math.floor(offset || 1));
  const end = Math.min(total, start + limit - 1);
  if (start > total) {
    return {
      ok: false,
      output: `offset ${start} is beyond end of file (${total} lines) in ${relTo(root, absPath)}`,
    };
  }
  const slice = allLines.slice(start - 1, end);
  if (whole < Infinity && slice.reduce((n, l) => n + l.length + 1, 0) > whole) {
    const shown = beginning(allLines, BEGIN), rest = declarations(allLines, shown + 1), list = rest.length > 120 ? [...rest.slice(0, 120), `[${rest.length - 120} more]`] : rest;
    return {
      ok: true,
      output: `${relTo(root, absPath)} · ${total} lines · ${fmtBytes(stat.size)} · long, so only lines 1-${shown} are shown\n${headTail(allLines.slice(0, shown).join("\n"), BEGIN).text}\n[Lines ${shown + 1}-${total} are NOT shown. ${list.length ? `Declared there:\n${list.join("\n")}\n` : ""}Read the parts you need with offset and limit, or find them with search_code, before you say anything about them or edit them.]`,
      meta: { path: relTo(root, absPath), totalLines: total, from: 1, to: shown },
    };
  }
  const body = numbers ? numberLines(slice, start) : slice.join("\n");
  const shown = { text: body, truncated: false };
  const capped = headTail(shown.text, 60_000);
  const header = `${relTo(root, absPath)} · ${total} lines · ${fmtBytes(stat.size)} · showing ${start}-${end}${numbers ? ", numbered" : ""}`;
  const footer = end < total ? `\n[truncated — use offset ${end + 1} to continue]` : "";
  return {
    ok: true,
    output: `${header}\n${capped.text}${footer}`,
    meta: { path: relTo(root, absPath), totalLines: total, from: start, to: end },
  };
}

export const readFileTool: ToolDef = {
  name: "read_file",
  description:
    "Read one or more text files. Pass `path` for a single file or `paths` to read several files in one call (more efficient). A long file shows its beginning and a list of what it declares where; read the parts you need with offset/limit. Only a range shows line numbers ('N | ' is not part of the file).",
  kind: "read",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path relative to the workspace root." },
      paths: {
        type: "array",
        items: { type: "string" },
        description: "Multiple file paths to read in one call (preferred for bulk inspection).",
      },
      offset: { type: "integer", description: "1-based line to start from (default 1)." },
      limit: { type: "integer", description: "Maximum lines to return (default 2000)." },
    },
  },
  paths(args) {
    if (Array.isArray(args?.paths)) return args.paths.filter((p: unknown) => typeof p === "string");
    return typeof args?.path === "string" ? [args.path] : [];
  },
  async run(args: any, ctx: ToolContext): Promise<ToolResult> {
    const limit = Math.min(Math.max(1, Math.floor(args?.limit ?? ctx.cfg.readLineCap)), ctx.cfg.readLineCap);
    const offset = Math.max(1, Math.floor(args?.offset ?? 1)), numbers = args?.offset != null, asked = numbers || args?.limit != null;

    if (Array.isArray(args?.paths) && args.paths.length > 0) {
      const list: string[] = args.paths.slice(0, 20); // hard cap: one call = up to 20 files
      const resolved: string[] = [];
      for (const p of list) {
        if (typeof p !== "string" || p.trim() === "") continue;
        try {
          resolved.push(safeResolve(ctx.root, p, { mustExist: false }));
        } catch (err: any) {
          return { ok: false, output: `invalid path "${p}": ${err?.message ?? err}` };
        }
      }
      if (resolved.length === 0) return { ok: false, output: "paths array contained no valid strings" };
      const size = new Map(resolved.map((p) => [p, fs.statSync(p, { throwIfNoEntry: false })?.size ?? 0])), whole = new Set<string>();
      let room = TOGETHER;
      for (const [p, n] of [...size].sort((a, b) => a[1] - b[1])) if ((room -= n) >= 0) whole.add(p);
      const results = await Promise.all(
        resolved.map((p) => readSingleFile(p, ctx.root, offset, limit, numbers, asked ? Infinity : whole.has(p) ? WHOLE : BEGIN * 1.5).catch((e) => ({ ok: false, output: `read failed: ${e?.message ?? e}` })))
      );
      const okCount = results.filter((r) => r.ok).length;
      const body = results.map((r) => r.output).join("\n\n");
      return {
        ok: okCount === results.length,
        output: `read ${resolved.length} files (${okCount} ok):\n\n${body}`,
        meta: { files: resolved.length, ok: okCount },
      };
    }

    if (typeof args?.path !== "string") {
      return { ok: false, output: "read_file requires `path` (string) or `paths` (string[])" };
    }
    let abs: string;
    try {
      abs = safeResolve(ctx.root, args.path, { mustExist: false });
    } catch (err: any) {
      return { ok: false, output: err?.message ?? String(err) };
    }
    return readSingleFile(abs, ctx.root, offset, limit, numbers, asked ? Infinity : WHOLE);
  },
};
