/** outline, list_files and view_image. */
import fs from "node:fs";
import type { ToolContext, ToolDef, ToolResult } from "../types";
import { relTo, safeResolve } from "../util";

export const DECL = /^\s*(?:export\s+(?:default\s+)?)?(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|def|fn|func|struct|trait|impl|module)\b|^\s*export\s+(?:const|let)\b|^#{1,3}\s/;

/** Lines that declare something, with their numbers, from line `from` on. */
export const declarations = (lines: string[], from = 1) => lines.flatMap((l, i) => (i + 1 >= from && DECL.test(l) ? [`${i + 1}| ${l.trim().slice(0, 120)}`] : []));

export const outlineTool: ToolDef = {
  name: "outline",
  description: "List declarations with line numbers for up to 20 files. Much cheaper than reading whole files; then read only the ranges you need.",
  kind: "read",
  parameters: { type: "object", properties: { paths: { type: "array", items: { type: "string" } } }, required: ["paths"] },
  async run(args: any, ctx: ToolContext): Promise<ToolResult> {
    if (!Array.isArray(args.paths) || !args.paths.length) return { ok: false, output: "outline requires `paths`" };
    let ok = true;
    const out = args.paths.slice(0, 20).map((p: string) => {
      try {
        const abs = safeResolve(ctx.root, p, { mustExist: true });
        if (fs.statSync(abs).size > 1_000_000) throw new Error("file too large");
        const lines = fs.readFileSync(abs, "utf8").split("\n");
        const hits = declarations(lines);
        return `=== ${p} (${lines.length} lines)\n${hits.slice(0, 80).join("\n") || "no declarations found"}`;
      } catch (e: any) {
        ok = false;
        return `=== ${p}: ${e.message}`;
      }
    });
    return { ok, output: out.join("\n") };
  },
};

export function listProject(root: string, pattern = "**/*", limit = 300): string[] {
  const out: string[] = [];
  for (const raw of new Bun.Glob(pattern).scanSync({ cwd: root, dot: false, onlyFiles: true, followSymlinks: false })) {
    const f = raw.replaceAll("\\", "/");
    if (/(^|\/)(node_modules|dist|build|target|coverage|venv|__pycache__)\//.test(f)) continue;
    out.push(f);
    if (out.length >= limit) break;
  }
  return out.sort();
}

export const listFilesTool: ToolDef = {
  name: "list_files",
  description: "List files matching a glob such as src/**/*.ts.",
  kind: "read",
  parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } } },
  async run(args: any, ctx: ToolContext): Promise<ToolResult> {
    try {
      const dir = args.path && args.path !== "." ? safeResolve(ctx.root, String(args.path), { mustExist: true }) : ctx.root;
      const pattern = String(args.pattern ?? "**/*");
      if (pattern.startsWith("/") || pattern.includes("..")) return { ok: false, output: "pattern must stay inside the workspace" };
      const files = listProject(dir, pattern, 200);
      return { ok: true, output: files.join("\n") || "no files match" };
    } catch (e: any) {
      return { ok: false, output: e.message };
    }
  },
};

export const IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml" };

export const viewImageTool: ToolDef = {
  name: "view_image",
  description: "Show an image file (png, jpg, gif, webp, svg) to the user, and to you if the model server supports vision.",
  kind: "read",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  async run(args: any, ctx: ToolContext): Promise<ToolResult> {
    try {
      const abs = safeResolve(ctx.root, String(args.path), { mustExist: true });
      const ext = abs.split(".").pop()!.toLowerCase();
      if (!IMAGE_TYPES[ext]) return { ok: false, output: `not a supported image type: ${args.path}` };
      const size = fs.statSync(abs).size;
      if (size > 8_000_000) return { ok: false, output: "image is larger than 8 MB" };
      const head = fs.readFileSync(abs).subarray(0, 24);
      const dims = ext === "png" && head.length >= 24 ? ` ${head.readUInt32BE(16)}x${head.readUInt32BE(20)}` : "";
      const seen = ctx.cfg.vision && ext !== "svg" ? "it is attached for you to inspect" : "you cannot see its pixels, so do not describe them";
      return { ok: true, output: `${relTo(ctx.root, abs)}: ${ext}${dims}, ${size} bytes. Shown to the user; ${seen}.`, meta: { image: relTo(ctx.root, abs) } };
    } catch (e: any) {
      return { ok: false, output: e.message };
    }
  },
};
