/**
 * tokencode — utilities: path sandboxing, formatting, token estimation, signals.
 */
import path from "node:path";
import fs from "node:fs";
import { PathError } from "./types";

// Re-export so consumers can import both helpers and errors from one place.
export { PathError };

let seqCounter = 0;
export function nextSeq(prefix: string): string {
  seqCounter += 1;
  return `${prefix}${seqCounter}`;
}

// ---------------------------------------------------------------------------
// Token estimation
// ---------------------------------------------------------------------------

/** Cheap, deterministic token estimate (~3.5 chars/token for code+english). */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3.5);
}

// ---------------------------------------------------------------------------
// Path sandboxing
// ---------------------------------------------------------------------------

function deepestExisting(realPath: string): string {
  let cur = realPath;
  for (;;) {
    try {
      return fs.realpathSync(cur);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return realPath; // give up, use lexical
      cur = parent;
    }
  }
}

/**
 * Resolve `target` inside the sandbox root and refuse any escape.
 *
 * - Relative paths are resolved against `root`.
 * - Absolute paths are accepted ONLY if they are already inside `root`.
 * - `..` traversal that escapes the root is rejected.
 * - Symlinks are resolved via realpath of the deepest existing ancestor, so a
 *   symlink pointing outside the root is rejected too.
 *
 * Returns the resolved absolute path.
 */
export function safeResolve(root: string, target: string, opts?: { mustExist?: boolean; allowRoot?: boolean }): string {
  if (typeof target !== "string" || target.trim() === "") {
    throw new PathError("path must be a non-empty string");
  }
  if (target.includes("\0")) throw new PathError("path contains a null byte");
  const clean = target.trim();

  const rootReal = fs.realpathSync(root);
  let candidate: string;
  if (path.isAbsolute(clean)) {
    candidate = path.resolve(clean);
  } else {
    candidate = path.resolve(rootReal, clean);
  }

  // lexical check first (cheap, gives clear errors).
  // rel === "" means the target IS the root — rejected for files, but a valid
  // cwd for shell commands (opts.allowRoot).
  const rel = path.relative(rootReal, candidate);
  if (rel === "") {
    if (opts?.allowRoot) return rootReal;
    throw new PathError(`path escapes workspace root: ${target}`);
  }
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new PathError(`path escapes workspace root: ${target}`);
  }

  // A dangling link passes realpath checks on its parent, yet a write would follow it.
  let step = rootReal;
  for (const part of rel.split(path.sep)) {
    step = path.join(step, part);
    let st: fs.Stats;
    try { st = fs.lstatSync(step); } catch { break; }
    if (st.isSymbolicLink() && !fs.existsSync(step)) throw new PathError(`path goes through a dangling link: ${target}`);
  }

  // realpath check (symlink escape)
  const real = deepestExisting(candidate);
  const relReal = path.relative(rootReal, real);
  if (relReal.startsWith("..") || path.isAbsolute(relReal)) {
    throw new PathError(`path resolves outside workspace root through a link: ${target}`);
  }

  if (opts?.mustExist && !fs.existsSync(candidate)) {
    throw new PathError(`path does not exist: ${rel}`);
  }
  return candidate;
}

/** Normalize a path to workspace-relative form for display. */
export function relTo(root: string, abs: string): string {
  const r = path.relative(root, abs);
  return r === "" ? "." : r;
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

export function fmtMs(ms: number): string {
  if (ms < 1) return `${(ms * 1000).toFixed(0)}µs`;
  if (ms < 1000) return `${ms.toFixed(ms < 10 ? 1 : 0)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
  const m = Math.floor(ms / 60_000);
  return `${m}m${((ms % 60_000) / 1000).toFixed(0)}s`;
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}k`;
  return `${(n / (1024 * 1024)).toFixed(1)}M`;
}

export function fmtTokens(n: number | null | undefined): string {
  if (n == null) return "?";
  if (n < 1000) return String(n);
  if (n < 1000 * 1000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / (1000 * 1000)).toFixed(2)}M`;
}

/** Keep head + tail when text exceeds `cap`, with an elision marker. */
export function headTail(text: string, cap: number): { text: string; truncated: boolean; original: number } {
  if (text.length <= cap) return { text, truncated: false, original: text.length };
  const headLen = Math.floor(cap * 0.6);
  const tailLen = Math.max(0, cap - headLen - 40);
  const head = text.slice(0, headLen);
  const tail = text.slice(text.length - tailLen);
  const omitted = text.length - headLen - tailLen;
  const marker = `\n... [${omitted} chars omitted] ...\n`;
  return { text: head + marker + tail, truncated: true, original: text.length };
}

/** Truncate to cap keeping the head only, with a marker. */
export function truncateHead(text: string, cap: number): { text: string; truncated: boolean; original: number } {
  if (text.length <= cap) return { text, truncated: false, original: text.length };
  return { text: text.slice(0, cap) + `\n... [truncated, ${text.length - cap} more chars]`, truncated: true, original: text.length };
}

/** First line only (used in compact stubs). */
export function firstLine(text: string, max = 120): string {
  const i = text.indexOf("\n");
  const line = (i === -1 ? text : text.slice(0, i)).trim();
  return line.length > max ? line.slice(0, max) + "…" : line;
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

export function fnv1a(str: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

export function safeJsonParse<T = any>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

/**
 * Best-effort parse of model-produced JSON arguments: strips code fences and
 * trailing commas before giving up. Returns undefined when unparseable.
 */
export function parseModelJson(text: string): any {
  if (typeof text !== "string") return undefined;
  let s = text.trim();
  if (s === "") return undefined;
  if (s.startsWith("```")) {
    s = s.replace(/^```[a-zA-Z0-9_-]*\s*/, "").replace(/\s*```\s*$/, "");
  }
  try {
    return JSON.parse(s);
  } catch {
    /* fall through to repair */
  }
  try {
    const repaired = s.replace(/,\s*([}\]])/g, "$1");
    return JSON.parse(repaired);
  } catch {
    return undefined;
  }
}

/**
 * Extract all balanced top-level JSON objects from text, string/escape-aware.
 *
 * Small local models frequently emit several tool calls as concatenated
 * `{"name": ...}` objects on one line, or a truncated sequence where only the
 * first object is complete. This scanner recovers every complete top-level
 * object; nested braces are handled by depth counting, not regex.
 */
export function extractJsonObjects(text: string): any[] {
  const out: any[] = [];
  let depth = 0;
  let inStr = false;
  let esc = false;
  let start = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      if (depth > 0) inStr = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
      continue;
    }
    if (ch === "}") {
      if (depth === 0) continue;
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const slice = text.slice(start, i + 1);
        const parsed = parseModelJson(slice);
        if (parsed && typeof parsed === "object") out.push(parsed);
        start = -1;
      }
      continue;
    }
  }
  return out;
}

export function isBinarySample(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const t = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(new Error("aborted"));
    };
    function cleanup() {
      clearTimeout(t);
      signal?.removeEventListener("abort", onAbort);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Combine several abort signals into one controller without relying on
 * AbortSignal.any (which is missing from some type sets / runtimes).
 */
export function combineSignals(...signals: (AbortSignal | undefined)[]): AbortController {
  const ctrl = new AbortController();
  const signals2 = signals.filter((s): s is AbortSignal => !!s);
  if (signals2.some((s) => s.aborted)) {
    ctrl.abort();
    return ctrl;
  }
  const onAbort = (why: unknown) => ctrl.abort(why);
  for (const s of signals2) {
    s.addEventListener("abort", () => onAbort(s.reason), { once: true });
  }
  return ctrl;
}

/** Format `cat -n`-style numbered lines. startLine is 1-based. */
export function numberLines(lines: string[], startLine: number): string {
  const width = String(startLine + lines.length - 1).length;
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    out.push(`${String(startLine + i).padStart(width, " ")} | ${lines[i]}`);
  }
  return out.join("\n");
}

export function plural(n: number, word: string, pluralForm?: string): string {
  return n === 1 ? word : pluralForm ?? `${word}s`;
}

export function nowIso(): string {
  return new Date().toISOString();
}
