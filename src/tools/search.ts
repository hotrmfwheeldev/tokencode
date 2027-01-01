/**
 * tokencode — search_code tool.
 *
 * Uses ripgrep (`rg`) when available for speed; falls back to a pure
 * TypeScript walker+regex scan otherwise. Results are compact:
 * `path:line: text`, capped in both lines and bytes.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import type { ToolContext, ToolDef, ToolResult } from "../types";
import { clamp, headTail, relTo, safeResolve } from "../util";

let rgChecked: boolean | null = null;

/** Probe ripgrep availability once (cached). */
export function hasRipgrep(): boolean {
  if (rgChecked === null) {
    try {
      // Bun.which is synchronous and available in the target runtime.
      const which = (globalThis as any).Bun?.which as ((cmd: string) => string | null) | undefined;
      rgChecked = which ? !!which("rg") : false;
    } catch {
      rgChecked = false;
    }
  }
  return rgChecked;
}

export interface SearchOptions {
  pattern: string;
  glob?: string;
  path?: string;
  maxResults?: number;
  caseSensitive?: boolean;
  fixedString?: boolean;
  /** Test hook: force the TS fallback engine. */
  forceFallback?: boolean;
}

const RESULT_LINE_CAP = 200;
const OUTPUT_BYTES_CAP = 8000;

function trimLine(line: string): string {
  return line.length > 240 ? line.slice(0, 240) + "…" : line;
}

async function searchWithRipgrep(opts: SearchOptions, root: string, max: number): Promise<{ output: string; matches: number; truncated: boolean }> {
  const searchPath = opts.path ? safeResolve(root, opts.path, { mustExist: true }) : root;
  const args = [
    "rg",
    "--no-heading",
    "--color",
    "never",
    "--line-number",
    "--with-filename",
    "--max-columns",
    "240",
    "--max-columns-preview",
    "-m",
    String(max),
  ];
  if (opts.glob) args.push("-g", opts.glob);
  if (!opts.caseSensitive) args.push("-i");
  if (opts.fixedString) args.push("-F");
  // `--` must come AFTER all flags, right before the pattern, so -i/-F/-g are
  // not mistaken for paths.
  args.push("--", opts.pattern, searchPath);

  return new Promise((resolve) => {
    const proc = spawn(args[0], args.slice(1), { cwd: root });
    let out = "";
    let err = "";
    const timer = setTimeout(() => proc.kill("SIGKILL"), 15_000);
    proc.stdout!.on("data", (d: Buffer) => (out += d.toString("utf8")));
    proc.stderr!.on("data", (d: Buffer) => (err += d.toString("utf8")));
    proc.on("error", (e) => {
      clearTimeout(timer);
      resolve({ output: `ripgrep failed to start: ${e.message}`, matches: 0, truncated: false });
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 2 && err) {
        // rg exit 2 = error (bad regex etc.)
        resolve({ output: `ripgrep error: ${err.trim().slice(0, 300)}`, matches: 0, truncated: false });
        return;
      }
      const lines = out.split("\n").filter((l) => l.length > 0);
      const matches = lines.length;
      const shown = lines.slice(0, Math.min(max, RESULT_LINE_CAP)).map(trimLine);
      const truncated = matches > shown.length;
      let body = shown.join("\n");
      if (matches === 0 && code === 1) {
        resolve({ output: "no matches", matches: 0, truncated: false });
        return;
      }
      const capped = headTail(body, OUTPUT_BYTES_CAP);
      if (capped.truncated) body = capped.text;
      const suffix = truncated ? `\n[${matches} matches, showing ${shown.length} — narrow the pattern or raise max_results]` : "";
      resolve({ output: (body || "no matches") + suffix, matches, truncated: truncated || capped.truncated });
    });
  });
}

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", "target", "vendor", "__pycache__",
  ".venv", "venv", ".next", "coverage", ".tokencode", ".cache", "deps", ".idea", ".gradle",
]);
const SKIP_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".pdf", ".zip", ".gz", ".tgz",
  ".tar", ".br", ".7z", ".mp4", ".mp3", ".wav", ".mov", ".woff", ".woff2", ".ttf", ".otf",
  ".eot", ".sqlite", ".db", ".wasm", ".exe", ".dll", ".so", ".dylib", ".bin", ".lockb", ".node",
]);

async function searchFallback(opts: SearchOptions, root: string, max: number): Promise<{ output: string; matches: number; truncated: boolean }> {
  let regex: RegExp;
  try {
    regex = new RegExp(opts.fixedString ? opts.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : opts.pattern, opts.caseSensitive ? "" : "i");
  } catch (err: any) {
    return { output: `invalid regex: ${err?.message ?? err}`, matches: 0, truncated: false };
  }
  const basePath = opts.path ? safeResolve(root, opts.path, { mustExist: true }) : root;
  const only = (await fsp.stat(basePath)).isFile() ? path.basename(basePath) : null;
  const results: string[] = [];
  let truncated = false;
  let filesScanned = 0;
  const maxFiles = 3000;

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (results.length >= max || filesScanned >= maxFiles || depth > 12) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (only && ent.name !== only) continue;
      if (results.length >= max) {
        truncated = true;
        return;
      }
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name) || ent.name.startsWith(".")) continue;
        await walk(full, depth + 1);
      } else if (ent.isFile()) {
        if (filesScanned >= maxFiles) {
          truncated = true;
          return;
        }
        filesScanned++;
        const ext = path.extname(ent.name).toLowerCase();
        if (SKIP_EXT.has(ext)) continue;
        const relPath = relTo(root, full);
        if (opts.glob && !globMatch(opts.glob, relPath, ent.name)) continue;
        let stat;
        try {
          stat = await fsp.stat(full);
        } catch {
          continue;
        }
        if (stat.size > 512 * 1024) continue;
        let content: string;
        try {
          content = await fsp.readFile(full, "utf8");
        } catch {
          continue;
        }
        const lines = content.split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (regex.test(lines[i])) {
            results.push(`${relPath}:${i + 1}: ${trimLine(lines[i])}`);
            if (results.length >= max) {
              truncated = true;
              break;
            }
          }
        }
      }
    }
  };

  await walk(only ? path.dirname(basePath) : basePath, 0);
  if (results.length === 0) return { output: "no matches", matches: 0, truncated: false };
  const capped = headTail(results.join("\n"), OUTPUT_BYTES_CAP);
  const suffix = truncated ? `\n[result cap ${max} reached — narrow the pattern]` : "";
  return { output: capped.text + suffix, matches: results.length, truncated: truncated || capped.truncated };
}

/** Minimal glob (* ? ** {a,b}) matcher applied to the basename and relative path. */
export function globMatch(glob: string, relPath: string, base: string): boolean {
  const re = globToRegex(glob);
  return re.test(relPath) || re.test(base);
}

export function globToRegex(glob: string): RegExp {
  let s = "", group = false;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        s += ".*";
        i++;
        if (glob[i + 1] === "/") i++;
      } else {
        s += "[^/]*";
      }
    } else if (c === "?") {
      s += "[^/]";
    } else if (c === "{" && !group && glob.includes("}", i)) {
      s += "(?:";
      group = true;
    } else if (group && (c === "," || c === "}")) {
      s += c === "," ? "|" : ")";
      if (c === "}") group = false;
    } else {
      s += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`(^|/)${s}$`);
}

export async function searchCode(opts: SearchOptions, ctx: ToolContext): Promise<ToolResult> {
  if (!opts || typeof opts.pattern !== "string" || opts.pattern === "") {
    return { ok: false, output: "search_code requires `pattern` (non-empty string)" };
  }
  const max = clamp(Math.floor(opts.maxResults ?? ctx.cfg.searchMaxResults), 1, 500);
  let engine = "rg";
  let result: { output: string; matches: number; truncated: boolean };
  if (!opts.forceFallback && hasRipgrep()) {
    result = await searchWithRipgrep(opts, ctx.root, max);
    if (result.output.startsWith("ripgrep failed to start")) {
      engine = "fallback";
      result = await searchFallback(opts, ctx.root, max);
    }
  } else {
    engine = "fallback";
    result = await searchFallback(opts, ctx.root, max);
  }
  return {
    ok: !result.output.startsWith("invalid regex") && !result.output.startsWith("ripgrep error"),
    output: result.output,
    meta: { engine, matches: result.matches, truncated: result.truncated },
  };
}

export const searchCodeTool: ToolDef = {
  name: "search_code",
  description:
    "Search file contents with a regex (ripgrep). Options: glob filename filter, path to search within, max_results, case_sensitive, fixed_string. Prefer several searches in one response over sequential guesses.",
  kind: "read",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Regular expression to search for." },
      glob: { type: "string", description: "Filename glob filter, e.g. *.ts or src/**/*.{js,ts}." },
      path: { type: "string", description: "Directory or file to search within (default: workspace root)." },
      max_results: { type: "integer", description: "Maximum matches to return (default 60)." },
      case_sensitive: { type: "boolean", description: "Case-sensitive search (default false)." },
      fixed_string: { type: "boolean", description: "Treat pattern as a literal string, not a regex." },
    },
    required: ["pattern"],
  },
  paths(args) {
    // Only treat as a read-conflict when the search targets a specific file.
    return typeof args?.path === "string" && /\.\w+$/.test(args.path) ? [args.path] : [];
  },
  async run(args: any, ctx: ToolContext): Promise<ToolResult> {
    return searchCode(
      {
        pattern: args?.pattern,
        glob: typeof args?.glob === "string" ? args.glob : undefined,
        path: typeof args?.path === "string" ? args.path : undefined,
        maxResults: typeof args?.max_results === "number" ? args.max_results : undefined,
        caseSensitive: args?.case_sensitive === true,
        fixedString: args?.fixed_string === true,
      },
      ctx
    );
  },
};
