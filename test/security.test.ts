/**
 * tokencode tests — path security: traversal, absolute escapes, symlinks.
 */
import { describe, test, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { safeResolve, PathError } from "../src/util";
import { makeEngine, rmTree, type EngineHandle } from "./helpers";
import type { ToolContext } from "../src/types";

describe("safeResolve", () => {
  test("resolves relative paths inside root", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-sec-"));
    try {
      expect(safeResolve(root, "src/a.ts")).toBe(path.join(root, "src/a.ts"));
      expect(safeResolve(root, "./src/../a.ts")).toBe(path.join(root, "a.ts"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("accepts absolute paths already inside root", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-sec-"));
    try {
      const inside = path.join(root, "x.ts");
      expect(safeResolve(root, inside)).toBe(inside);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects traversal outside root", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-sec-"));
    try {
      expect(() => safeResolve(root, "../escape.txt")).toThrow(PathError);
      expect(() => safeResolve(root, "../../etc/passwd")).toThrow(PathError);
      expect(() => safeResolve(root, "src/../../../../etc/passwd")).toThrow(PathError);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects absolute paths outside root", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-sec-"));
    try {
      expect(() => safeResolve(root, "/etc/passwd")).toThrow(PathError);
      expect(() => safeResolve(root, path.join(os.tmpdir(), "other/place.txt"))).toThrow(PathError);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects symlink escape", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-sec-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-out-"));
    try {
      fs.symlinkSync(outside, path.join(root, "evil-link"), "dir");
      expect(() => safeResolve(root, "evil-link/secret.txt")).toThrow(PathError);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("rejects null bytes and empty strings", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tokencode-sec-"));
    try {
      expect(() => safeResolve(root, "a\0b")).toThrow(PathError);
      expect(() => safeResolve(root, "  ")).toThrow(PathError);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

async function withEngine(fn: (h: EngineHandle) => Promise<void>) {
  const h = await makeEngine({ handler: () => [{ content: "ok" }] });
  try {
    await fn(h);
  } finally {
    h.jobs.disposeAll();
    h.closeMock();
    await rmTree(h.root);
  }
}

function ctxFor(h: EngineHandle): ToolContext {
  return {
    root: h.root,
    cfg: h.cfg,
    jobs: h.jobs,
    locks: h.locks,
    metrics: h.metrics,
    log: { event() {}, error() {}, close() {} },
    signal: new AbortController().signal,
    markRepoDirty: () => h.repo.markDirty(),
  };
}

describe("tools respect the sandbox", () => {
  test("read_file refuses traversal", async () => {
    await withEngine(async (h) => {
      const res = await h.registry.get("read_file")!.run({ path: "../../etc/passwd" }, ctxFor(h));
      expect(res.ok).toBe(false);
      expect(res.output).toContain("escapes workspace root");
    });
  });

  test("run_shell refuses cwd outside root", async () => {
    await withEngine(async (h) => {
      const res = await h.registry.get("run_shell")!.run({ command: "pwd", cwd: "/etc" }, ctxFor(h));
      expect(res.ok).toBe(false);
      expect(res.output).toContain("invalid cwd");
    });
  });

  test("search refuses paths outside root (via dispatch error handling)", async () => {
    await withEngine(async (h) => {
      const { dispatchTool } = await import("../src/tools");
      const res = await dispatchTool(h.registry, { id: "x", name: "search_code", args: JSON.stringify({ pattern: "root", path: "/etc" }), source: "native" }, ctxFor(h));
      expect(res.ok).toBe(false);
    });
  });
});
