/**
 * tokencode tests — edit_file modes, validation and restore-on-failure.
 */
import { describe, test, expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeEngine, rmTree, type EngineHandle } from "./helpers";
import type { ToolContext } from "../src/types";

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

describe("edit_file", () => {
  test("exact single replacement with snippet", async () => {
    await withEngine(async (h) => {
      const ctx = ctxFor(h);
      const res = await h.registry.get("edit_file")!.run(
        { path: "src/util.ts", old_string: "  return a + b;", new_string: "  return a + b + 0;" },
        ctx
      );
      expect(res.ok).toBe(true);
      expect(res.output).toContain("replaced 1 occurrence");
      expect(res.output).toContain("2 |   return a + b + 0;");
      const content = fs.readFileSync(path.join(h.root, "src/util.ts"), "utf8");
      expect(content).toContain("a + b + 0");
    });
  });

  test("multiple occurrences error includes count and line", async () => {
    await withEngine(async (h) => {
      const ctx = ctxFor(h);
      // two identical lines exist in index.ts ("}" appears often; use a unique dup)
      fs.writeFileSync(path.join(h.root, "dup.txt"), "alpha\nbeta\nalpha\n");
      const res = await h.registry.get("edit_file")!.run(
        { path: "dup.txt", old_string: "alpha", new_string: "gamma" },
        ctx
      );
      expect(res.ok).toBe(false);
      expect(res.output).toContain("appears 2 times");
      expect(res.output).toContain("line 1");
      expect(fs.readFileSync(path.join(h.root, "dup.txt"), "utf8")).toBe("alpha\nbeta\nalpha\n");
    });
  });

  test("replace_all replaces every occurrence", async () => {
    await withEngine(async (h) => {
      const ctx = ctxFor(h);
      fs.writeFileSync(path.join(h.root, "dup.txt"), "alpha\nbeta\nalpha\n");
      const res = await h.registry.get("edit_file")!.run(
        { path: "dup.txt", old_string: "alpha", new_string: "gamma", replace_all: true },
        ctx
      );
      expect(res.ok).toBe(true);
      expect(res.output).toContain("replaced 2 occurrence");
      expect(fs.readFileSync(path.join(h.root, "dup.txt"), "utf8")).toBe("gamma\nbeta\ngamma\n");
    });
  });

  test("not-found error suggests whitespace match when close", async () => {
    await withEngine(async (h) => {
      const ctx = ctxFor(h);
      fs.writeFileSync(path.join(h.root, "ws.txt"), "    deeply indented line\n");
      const res = await h.registry.get("edit_file")!.run(
        { path: "ws.txt", old_string: "deeply indented line ", new_string: "x" }, // trailing space → not found, but trim-matches line 1
        ctx
      );
      expect(res.ok).toBe(false);
      expect(res.output).toContain("whitespace is ignored");
    });
  });

  test("range replacement and range deletion", async () => {
    await withEngine(async (h) => {
      const ctx = ctxFor(h);
      fs.writeFileSync(path.join(h.root, "lines.txt"), "one\ntwo\nthree\nfour\n");
      const res = await h.registry.get("edit_file")!.run(
        { path: "lines.txt", start_line: 2, end_line: 3, replacement: "TWO\nTHREE" },
        ctx
      );
      expect(res.ok).toBe(true);
      expect(fs.readFileSync(path.join(h.root, "lines.txt"), "utf8")).toBe("one\nTWO\nTHREE\nfour\n");

      const res2 = await h.registry.get("edit_file")!.run(
        { path: "lines.txt", start_line: 1, end_line: 1, replacement: "" },
        ctx
      );
      expect(res2.ok).toBe(true);
      expect(fs.readFileSync(path.join(h.root, "lines.txt"), "utf8")).toBe("TWO\nTHREE\nfour\n");
    });
  });

  test("invalid range leaves file untouched", async () => {
    await withEngine(async (h) => {
      const ctx = ctxFor(h);
      const before = fs.readFileSync(path.join(h.root, "src/util.ts"), "utf8");
      const res = await h.registry.get("edit_file")!.run(
        { path: "src/util.ts", start_line: 1, end_line: 999, replacement: "nope" },
        ctx
      );
      expect(res.ok).toBe(false);
      expect(res.output).toContain("beyond end of file");
      expect(fs.readFileSync(path.join(h.root, "src/util.ts"), "utf8")).toBe(before);
    });
  });

  test("full rewrite creates files (and directories)", async () => {
    await withEngine(async (h) => {
      const ctx = ctxFor(h);
      const res = await h.registry.get("edit_file")!.run(
        { path: "src/new/nested.ts", content: "export const x = 1;\n" },
        ctx
      );
      expect(res.ok).toBe(true);
      expect(res.output).toContain("created");
      expect(fs.readFileSync(path.join(h.root, "src/new/nested.ts"), "utf8")).toBe("export const x = 1;\n");
    });
  });

  test("identical rewrite reports no changes", async () => {
    await withEngine(async (h) => {
      const ctx = ctxFor(h);
      const content = fs.readFileSync(path.join(h.root, "src/util.ts"), "utf8");
      const res = await h.registry.get("edit_file")!.run({ path: "src/util.ts", content }, ctx);
      expect(res.ok).toBe(true);
      expect(res.output).toContain("no changes needed");
    });
  });

  test("fields that were only filled in because they exist do not count", async () => {
    await withEngine(async (h) => {
      const ctx = ctxFor(h), edit = (a: object) => h.registry.get("edit_file")!.run(a, ctx), text = (f: string) => fs.readFileSync(path.join(h.root, f), "utf8");
      // a new file, as small models write it
      for (const [f, a] of [["n1.js", { old_string: "", new_string: "a();\n" }], ["n2.js", { old_string: "", new_string: "a();\n", content: "a();\n" }], ["n3.js", { old_string: "", new_string: "", content: "a();\n", start_line: 0, end_line: 0, replacement: "" }]] as const) {
        expect((await edit({ path: f, ...a })).output).toStartWith(`created ${f}`);
        expect(text(f)).toBe("a();\n");
      }
      expect((await edit({ path: "n1.js", old_string: "a", new_string: "b", content: "", start_line: 0 })).ok).toBe(true);
      expect((await edit({ path: "n2.js", old_string: "", new_string: "", start_line: 1, end_line: 1, replacement: "c();" })).ok).toBe(true);
      expect([text("n1.js"), text("n2.js")]).toEqual(["b();\n", "c();\n"]);
      // but a file that has text is never replaced by a change that says nothing about it
      expect((await edit({ path: "n1.js", old_string: "", new_string: "x();\n" })).ok).toBe(false);
      expect(text("n1.js")).toBe("b();\n");
      expect((await edit({ path: "empty.js", content: "" })).ok).toBe(true);
    });
  });

  test("conflicting modes rejected", async () => {
    await withEngine(async (h) => {
      const ctx = ctxFor(h);
      const res = await h.registry.get("edit_file")!.run(
        { path: "src/util.ts", old_string: "a", new_string: "b", content: "c" },
        ctx
      );
      expect(res.ok).toBe(false);
      expect(res.output).toContain("conflicting modes");
    });
  });

  test("path traversal is rejected", async () => {
    await withEngine(async (h) => {
      const ctx = ctxFor(h);
      const res = await h.registry.get("edit_file")!.run(
        { path: "../outside.txt", old_string: "a", new_string: "b" },
        ctx
      );
      expect(res.ok).toBe(false);
      expect(res.output).toContain("escapes workspace root");
    });
  });
});
