/**
 * tokencode — edit_file tool.
 *
 * Three edit modes:
 *   1. old_string → new_string exact replacement (with replace_all option)
 *   2. start_line..end_line range replacement
 *   3. full-file rewrite via `content`
 *
 * Every successful edit is VERIFIED: the expected result is computed in
 * memory, written, then re-read from disk and compared. On mismatch the
 * original bytes are restored and the tool reports failure — the user's file
 * is never left corrupted by a bad write.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { ToolContext, ToolDef, ToolResult } from "../types";
import { relTo, safeResolve } from "../util";
import { lineDiff } from "./diff";
import { holding, places, projectFiles, resembling, whereIs } from "./near";

function countOccurrences(haystack: string, needle: string): number {
  if (needle === "") return 0;
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count += 1;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

/** Build a ±2-line numbered snippet around the first changed region. */
function changeSnippet(beforeLines: string[], afterLines: string[], maxLines = 24): string {
  let first = 0;
  while (first < Math.min(beforeLines.length, afterLines.length) && beforeLines[first] === afterLines[first]) first += 1;
  let lastB = beforeLines.length - 1;
  let lastA = afterLines.length - 1;
  while (lastB >= first && lastA >= first && beforeLines[lastB] === afterLines[lastA]) {
    lastB -= 1;
    lastA -= 1;
  }
  const ctx0 = Math.max(0, first - 2);
  const ctx1 = Math.min(afterLines.length - 1, lastA + 2);
  const width = String(ctx1 + 1).length;
  const out: string[] = [];
  for (let i = ctx0; i <= ctx1; i++) {
    out.push(`${String(i + 1).padStart(width, " ")} | ${afterLines[i]}`);
  }
  if (ctx1 - ctx0 + 1 > maxLines) {
    out.length = maxLines;
    out.push(`... snippet clipped`);
  }
  return out.join("\n");
}

function findWhitespaceNearMatch(content: string, needle: string): string | null {
  // If exact match failed, look for a line that matches when trimmed.
  const needleLines = needle.split("\n");
  if (needleLines.length !== 1) return null;
  const target = needleLines[0].trim();
  if (!target) return null;
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === target) {
      return `line ${i + 1} matches when whitespace is ignored ("${lines[i].trim().slice(0, 60)}")`;
    }
  }
  return null;
}

/** The lines an edit that found nothing was probably meant for, so that the model need not read the file again. */
export function aimed(text: string, old: string): string {
  const lines = text.split("\n"), wanted = old.split("\n").map((l) => l.trim()), at = new Map<string, number[]>(), votes = new Map<number, number>();
  lines.forEach((l, i) => { const t = l.trim(); if (t.length > 3) (at.get(t) ?? at.set(t, []).get(t)!).push(i); });
  wanted.forEach((w, i) => { const all = at.get(w) ?? []; for (const n of all) votes.set(n - i, (votes.get(n - i) ?? 0) + 1 / all.length); });
  const [best, next] = [...votes].sort((a, b) => b[1] - a[1]), small = text.length <= 1500;
  // No line is as in it, or several places fit as well: then by the words.
  const like = small ? null : best && best[1] !== next?.[1] ? [best[0], best[0] + wanted.length] : resembling(text, old);
  if (!small && !like) return "";
  const from = small ? 0 : Math.max(0, like![0]! - 3), to = small ? lines.length : Math.min(lines.length, like![1]! + 4);
  const now = lines.slice(from, to).join("\n");
  return now.trim() && now.length <= 4000 ? `. Nothing was changed. Lines ${from + 1}-${to} are now:\n${now}\nCopy old_string from these lines exactly.` : "";
}

/** What other coding tools call the same fields; models learned those too. */
const ALSO = { old_string: ["old_str", "old_text", "oldText", "oldString", "search"], new_string: ["new_str", "new_text", "newText", "newString", "replace"], content: ["file_text", "text", "contents"] };
/** An edit that says too little: what came, and what is missing. */
function missing(a: any, abs: string): string {
  const came = Object.keys(a).filter((k) => k !== "path" && a[k] != null), there = fs.existsSync(abs), now = a.new_string ?? a.replacement;
  const rest = typeof now === "string" ? (there ? "Send it again with old_string, the exact lines that it replaces (or start_line and end_line)." : "The file does not exist yet: send its whole text as content.")
    : "Send {path, old_string, new_string}, {path, start_line, end_line, replacement} or, for a whole file, {path, content}.";
  return `Nothing was changed: ${came.length ? `only ${came.join(", ")} came with the path` : "only the path came"}. ${rest}`;
}

/** Small models fill in every field, and write a new file by replacing "" with its text. What is left empty does not count as a second way to edit. */
function meant(args: any, abs: string): any {
  const a = { ...args };
  for (const [k, others] of Object.entries(ALSO)) for (const o of others) if (a[k] === undefined && typeof a[o] === "string") { a[k] = a[o]; delete a[o]; }
  if (typeof a.old_string === "string" && a.new_string === undefined && typeof a.replacement === "string" && a.start_line == null) { a.new_string = a.replacement; delete a.replacement; }
  const text = (v: unknown) => typeof v === "string" && v !== "", range = Number(a.start_line) > 0;
  // old_string has to match exactly, so line numbers beside it add nothing
  if (text(a.old_string) || text(a.content)) for (const k of ["start_line", "end_line"]) if (!(Number(a[k]) > 0) || (text(a.old_string) && text(a.new_string))) delete a[k];
  if (a.content === "" && (text(a.old_string) || range || text(a.new_string))) delete a.content;
  if (a.old_string !== "") return a;
  let empty = true;
  try { empty = fs.statSync(abs).size < 4096 && !fs.readFileSync(abs, "utf8").trim(); } catch { /* not there yet */ }
  if (!text(a.content) && !range && text(a.new_string) && empty) a.content = a.new_string;
  if (text(a.content) || range) { delete a.old_string; delete a.new_string; }
  return a;
}

export const editFileTool: ToolDef = {
  name: "edit_file",
  description:
    "Edit a file in the workspace. Modes: (a) exact replace {path, old_string, new_string, replace_all?}; (b) line-range replace {path, start_line, end_line, replacement}, only with line numbers you were shown; (c) full rewrite {path, content}; (d) add to the end of a file {path, append: true, content}, for files too long for one reply. Reads the file back after writing to verify the change landed.",
  kind: "write",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string" },
      old_string: { type: "string", description: "Exact text to replace, with its indentation." },
      new_string: { type: "string" },
      replace_all: { type: "boolean", description: "Every occurrence, not just one." },
      start_line: { type: "integer", description: "First line of the range, from 1." },
      end_line: { type: "integer", description: "Last line of the range, included." },
      replacement: { type: "string", description: "New text for the range. \"\" deletes it." },
      append: { type: "boolean", description: "Add content at the end instead." },
      content: { type: "string", description: "The whole new file." },
    },
    required: ["path"],
  },
  paths(args) {
    return typeof args?.path === "string" ? [args.path] : [];
  },
  async run(args: any, ctx: ToolContext): Promise<ToolResult> {
    const rel = typeof args?.path === "string" ? args.path : null;
    if (!rel) return { ok: false, output: "edit_file requires `path`" };
    let abs: string;
    try {
      abs = safeResolve(ctx.root, rel, { mustExist: false });
    } catch (err: any) {
      return { ok: false, output: err?.message ?? String(err) };
    }
    const no = ctx.mayWrite?.(relTo(ctx.root, abs));
    if (no) return { ok: false, output: no };

    args = meant(args, abs);
    const hasOldNew = typeof args?.old_string === "string";
    const hasRange = args?.start_line != null || args?.end_line != null;
    const hasContent = typeof args?.content === "string";
    const modeCount = (hasOldNew ? 1 : 0) + (hasRange ? 1 : 0) + (hasContent ? 1 : 0);
    if (modeCount === 0) {
      return { ok: false, output: missing(args, abs) };
    }
    if (modeCount > 1) {
      return { ok: false, output: "edit_file received conflicting modes — pass exactly one of old_string/new_string, line range, or content" };
    }

    const exists = fs.existsSync(abs);
    if (!exists) {
      if (hasContent) {
        ctx.recordEdit?.(abs, null);
        // create (dirs included) — this is the one write that may create files
        await fsp.mkdir(path.dirname(abs), { recursive: true });
        await fsp.writeFile(abs, args.content, "utf8");
        ctx.markRepoDirty();
        const lines = args.content.split("\n").length;
        return {
          ok: true,
          output: `created ${relTo(ctx.root, abs)} (${lines} lines)`,
          meta: { path: relTo(ctx.root, abs), created: true, diff: lineDiff("", args.content) },
        };
      }
      return { ok: false, output: `file not found: ${rel}${whereIs(rel, await projectFiles(ctx.root)) || " — read it first (read_file)."} A new file is made with content.` };
    }

    let stat;
    try {
      stat = await fsp.stat(abs);
    } catch (err: any) {
      return { ok: false, output: `cannot stat ${rel}: ${err?.message ?? err}` };
    }
    if (stat.isDirectory()) return { ok: false, output: `${rel} is a directory` };
    if (stat.size > 4 * 1024 * 1024) return { ok: false, output: `${rel} is too large to edit (>4MB)` };

    const originalBuf = await fsp.readFile(abs); // raw bytes: the file may not be valid UTF-8
    const raw = originalBuf.toString("utf8");
    // Windows line endings: a model writes \n alone, so the whole edit happens without the \r, which come back when the file is written.
    const windows = raw.includes("\r\n") && !/(?:^|[^\r])\n/.test(raw), plain = (t: string) => t.replaceAll("\r\n", "\n");
    const original = windows ? plain(raw) : raw;
    if (windows) for (const k of ["old_string", "new_string", "replacement", "content"]) if (typeof args[k] === "string") args[k] = plain(args[k]);
    let expected: string;
    let summary: string;

    if (hasOldNew) {
      let oldStr: string = args.old_string;
      let newStr: string = typeof args.new_string === "string" ? args.new_string : "";
      if (!original.includes(oldStr)) { // a file with both kinds of line endings
        const other = plain(oldStr).replaceAll("\n", "\r\n");
        if (original.includes(other)) { oldStr = other; newStr = plain(newStr).replaceAll("\n", "\r\n"); }
      }
      if (oldStr === "") return { ok: false, output: "old_string must be non-empty (use content mode to create files)" };
      const occurrences = countOccurrences(original, oldStr);
      const replaceAll: boolean = args.replace_all === true;
      if (occurrences === 0) {
        const hint = findWhitespaceNearMatch(original, oldStr), lines = aimed(original, oldStr), at = hint || lines ? [] : await holding(ctx.root, oldStr, await projectFiles(ctx.root), rel.replaceAll("\\", "/"));
        return {
          ok: false,
          output: `old_string not found in ${rel}${hint ? `; but ${hint}` : at.length ? `. Those lines are in ${at.join(", ")}` : "; check exact indentation and whitespace"}${lines}`,
        };
      }
      if (occurrences > 1 && !replaceAll) {
        const firstLine = original.slice(0, original.indexOf(oldStr)).split("\n").length;
        return {
          ok: false,
          output: `old_string appears ${occurrences} times in ${rel} (first at line ${firstLine}). Provide more surrounding context to make it unique, or set replace_all: true.${places(original, oldStr)}`,
        };
      }
      expected = replaceAll ? original.split(oldStr).join(newStr) : original.replace(oldStr, () => newStr);
      summary = replaceAll ? `replaced ${occurrences} occurrence(s)` : "replaced 1 occurrence";
    } else if (hasRange) {
      const lines = original.split("\n");
      const start = Math.floor(args.start_line);
      const end = Math.floor(args.end_line ?? args.start_line);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 1 || end < start) {
        return { ok: false, output: `invalid range ${start}..${end}` };
      }
      if (start > lines.length) {
        return { ok: false, output: `start_line ${start} beyond end of file (${lines.length} lines)` };
      }
      if (end > lines.length) {
        return { ok: false, output: `end_line ${end} beyond end of file (${lines.length} lines)` };
      }
      const replacement: string = typeof args.replacement === "string" ? args.replacement : "";
      const before = lines.slice(0, start - 1);
      const after = lines.slice(end);
      const mid = replacement === "" ? [] : replacement.split("\n");
      expected = [...before, ...mid, ...after].join("\n");
      summary = `replaced lines ${start}-${end} (${mid.length} new lines)`;
    } else if (args.append === true) {
      expected = original + (original === "" || original.endsWith("\n") ? "" : "\n") + args.content;
      summary = `added ${args.content.trimEnd().split("\n").length} lines to the end`;
    } else {
      expected = args.content;
      summary = "full rewrite";
    }

    if (expected === original) {
      return {
        ok: true,
        output: `${relTo(ctx.root, abs)}: no changes needed (${summary} produced identical content)`,
        meta: { path: relTo(ctx.root, abs), unchanged: true },
      };
    }

    // Write, verify by re-reading, restore on mismatch.
    const written = windows ? plain(expected).replaceAll("\n", "\r\n") : expected;
    ctx.recordEdit?.(abs, originalBuf, stat.mode);
    try {
      await fsp.writeFile(abs, written, "utf8");
      const reread = await fsp.readFile(abs, "utf8");
      if (reread !== written) {
        await fsp.writeFile(abs, originalBuf);
        return {
          ok: false,
          output: `verification failed for ${rel}: file content after write did not match expected result — original content restored`,
        };
      }
    } catch (err: any) {
      // Attempt restore on any write error.
      try {
        await fsp.writeFile(abs, originalBuf);
      } catch {
        /* nothing more we can do */
      }
      return { ok: false, output: `write failed for ${rel}: ${err?.message ?? err} (original content restored if possible)` };
    }

    ctx.markRepoDirty();
    const beforeLines = original.split("\n");
    const afterLines = expected.split("\n");
    const snippet = changeSnippet(beforeLines, afterLines);
    return {
      ok: true,
      output: `${relTo(ctx.root, abs)}: ${summary} · ${beforeLines.length}→${afterLines.length} lines\n${snippet}`,
      meta: { path: relTo(ctx.root, abs), mode: hasOldNew ? "replace" : hasRange ? "range" : "rewrite", diff: lineDiff(original, expected) },
    };
  },
};
